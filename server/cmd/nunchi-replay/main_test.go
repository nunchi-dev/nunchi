package main

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/replay"
)

func labFixture(t *testing.T) string {
	t.Helper()
	dir := filepath.Join("..", "..", "..", "repro", "fixtures", "bundles", "lab-chromium-segments")
	if _, err := os.Stat(filepath.Join(dir, "manifest.json")); err != nil {
		t.Skipf("lab fixture not available: %v", err)
	}
	return dir
}

func runCommand(args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := run(context.Background(), args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func TestVerifyLabFixture(t *testing.T) {
	code, out, errOut := runCommand("verify", labFixture(t))
	if code != exitOK || !strings.HasPrefix(out, "ok: 4 files") {
		t.Fatalf("code %d\n%s%s", code, out, errOut)
	}
	code, out, _ = runCommand("verify", "-json", labFixture(t))
	var report struct {
		OK         bool   `json:"ok"`
		MerkleRoot string `json:"merkleRoot"`
	}
	if code != exitOK || json.Unmarshal([]byte(out), &report) != nil || !report.OK || len(report.MerkleRoot) != 64 {
		t.Fatalf("json report %s", out)
	}
}

func TestVerifyWithAKeyRejectsAnUnsignedBundle(t *testing.T) {
	unsigned := writeLabBundle(t)
	key := strings.Repeat("ab", 32)
	code, out, errOut := runCommand("verify", "-pubkey", key, unsigned)
	if code != exitMismatch || !strings.Contains(out, "signature-missing") || !strings.Contains(out, "signature missing") {
		t.Fatalf("verify -pubkey on an unsigned bundle: %d\n%s%s", code, out, errOut)
	}
	code, out, _ = runCommand("verify", "-json", "-pubkey", key, unsigned)
	var report struct {
		OK        bool   `json:"ok"`
		Signature string `json:"signature"`
	}
	if code != exitMismatch || json.Unmarshal([]byte(out), &report) != nil || report.OK || report.Signature != "missing" {
		t.Fatalf("json: %d %s", code, out)
	}
	if code, out, _ := runCommand("verify", unsigned); code != exitOK || !strings.Contains(out, "signature absent") {
		t.Fatalf("without a key the signature is optional: %d %s", code, out)
	}
}

func TestVerifyWithAKeyChecksTheKeyID(t *testing.T) {
	public, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	signed := writeLabBundle(t)
	signBundle(t, signed, private)
	id := replay.KeyID(public)
	code, out, errOut := runCommand("verify", "-pubkey", hex.EncodeToString(public), signed)
	if code != exitOK || !strings.Contains(out, "signature valid (key "+id+")") {
		t.Fatalf("verify with the signing key: %d\n%s%s", code, out, errOut)
	}
	// A key other than the one the signature names is not tried: the bundle was signed by a key
	// the verifier does not hold.
	other, _, _ := ed25519.GenerateKey(nil)
	code, out, errOut = runCommand("verify", "-pubkey", base64.StdEncoding.EncodeToString(other), signed)
	if code != exitMismatch || !strings.Contains(out, "signature-unknown-key") || !strings.Contains(out, replay.KeyID(other)) {
		t.Fatalf("verify with another key: %d\n%s%s", code, out, errOut)
	}
	code, out, _ = runCommand("verify", "-json", "-pubkey", hex.EncodeToString(other), signed)
	var report struct {
		OK        bool   `json:"ok"`
		Signature string `json:"signature"`
		KeyID     string `json:"keyId"`
	}
	if code != exitMismatch || json.Unmarshal([]byte(out), &report) != nil || report.OK || report.Signature != "unknown-key" || report.KeyID != id {
		t.Fatalf("json: %d %s", code, out)
	}
}

// signBundle signs the Merkle root of the bundle directory dir with key, naming the key by its id.
func signBundle(t *testing.T, dir string, key ed25519.PrivateKey) {
	t.Helper()
	path := filepath.Join(dir, replay.ManifestName)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var manifest contract.BundleManifest
	if err := json.Unmarshal(data, &manifest); err != nil {
		t.Fatal(err)
	}
	root, err := hex.DecodeString(manifest.MerkleRoot)
	if err != nil {
		t.Fatal(err)
	}
	manifest.Signature = &contract.Signature{
		Alg: "ed25519", KeyID: replay.KeyID(key.Public().(ed25519.PublicKey)),
		Value: base64.StdEncoding.EncodeToString(ed25519.Sign(key, root)),
	}
	if data, err = json.Marshal(manifest); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestCheckAndRecomputeWithoutNetworkEvidence(t *testing.T) {
	code, out, _ := runCommand("check", labFixture(t))
	if code != exitOK || !strings.Contains(out, "no network evidence") {
		t.Fatalf("check: %d %s", code, out)
	}
	outDir := t.TempDir()
	code, out, errOut := runCommand("recompute", "-bundle", labFixture(t), "-out", outDir, "ja4=ja4-v1")
	if code != exitOK || !strings.Contains(out, "no network derivations") {
		t.Fatalf("recompute: %d %s %s", code, out, errOut)
	}
	if entries, _ := os.ReadDir(outDir); len(entries) != 0 {
		t.Fatal("nothing is written without derivations")
	}
}

func TestIngestReplaysAgainstALocalServer(t *testing.T) {
	var (
		mu   sync.Mutex
		seen = map[string]bool{}
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			SID       string `json:"sid"`
			PayloadID string `json:"payloadId"`
		}
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &payload)
		mu.Lock()
		defer mu.Unlock()
		if seen[payload.SID+payload.PayloadID] {
			_, _ = w.Write([]byte(`{"status":"duplicate"}`))
			return
		}
		seen[payload.SID+payload.PayloadID] = true
		_, _ = w.Write([]byte(`{"status":"stored"}`))
	}))
	defer server.Close()
	code, out, errOut := runCommand("ingest", "-url", server.URL+"/collect", "-duplicates", labFixture(t))
	if code != exitOK || strings.Count(out, " ok ") != 6 {
		t.Fatalf("ingest: %d\n%s%s", code, out, errOut)
	}
	code, _, errOut = runCommand("ingest", "-url", "https://collect.example.com/collect", labFixture(t))
	if code != exitError || !strings.Contains(errOut, "not a loopback address") {
		t.Fatalf("remote target: %d %s", code, errOut)
	}
}

// writeLabBundle writes a three-segment bundle (full, delta, heartbeat) like `nunchi run --plan`
// does, so that these tests do not need repro/fixtures in the tree.
func writeLabBundle(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	files := map[string][]byte{
		"client/signals.jsonl": []byte(`{"ctx":"window","id":"env.navigator","ok":true,"raw":{"platform":"Linux x86_64"},"v":1}` + "\n"),
	}
	manifest := contract.BundleManifest{
		BundleVersion: 1, SessionID: "lab_0123456789abcdef", CreatedAt: "2026-12-02T09:15:00.000Z",
		ConsentLevel: "T1", Origin: "lab",
		SDK: contract.Build{Version: "0.0.0", BuildHash: "dev"}, Server: contract.Build{Version: "test", BuildHash: "test"},
		RegistryVersion: contract.RegistryVersion, Collectors: []contract.CollectorRef{},
	}
	for i, mode := range []string{"full", "delta", "heartbeat"} {
		id := fmt.Sprintf("0192f4a1-0000-7000-8000-%012d", i+1)
		files["client/payloads/"+id+".json"] = fmt.Appendf(nil, `{"mode":%q,"nonce":"n_%016d","payloadId":%q,"sid":%q}`+"\n", mode, i, id, manifest.SessionID)
		manifest.Segments = append(manifest.Segments, contract.Segment{PayloadID: id, Mode: mode, ReceivedAt: fmt.Sprintf("2026-12-02T09:15:0%d.000Z", i), Attempt: 1})
	}
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var digests []replay.FileDigest
	for _, p := range paths {
		target := filepath.Join(dir, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, files[p], 0o644); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(files[p])
		entry := contract.FileEntry{Path: p, SHA256: hex.EncodeToString(sum[:]), MediaType: "application/json", Bytes: int64(len(files[p])), Role: "client-raw"}
		manifest.Files = append(manifest.Files, entry)
		digests = append(digests, replay.FileDigest{Path: p, SHA256: entry.SHA256})
	}
	var err error
	if manifest.MerkleRoot, err = replay.ManifestRoot(&manifest); err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, replay.ManifestName), data, 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

// bundleTar archives the bundle directory dir the way the admin API exports a bundle, after edit
// has changed its manifest or files; the manifest's file list and Merkle root are kept consistent.
func bundleTar(t *testing.T, dir string, edit func(*contract.BundleManifest, map[string][]byte)) []byte {
	t.Helper()
	bundle, err := replay.OpenBundle(dir)
	if err != nil {
		t.Fatal(err)
	}
	files := map[string][]byte{}
	for _, p := range bundle.Paths() {
		if files[p], err = bundle.ReadFile(p); err != nil {
			t.Fatal(err)
		}
	}
	manifest := bundle.Manifest
	if edit != nil {
		edit(&manifest, files)
	}
	known := map[string]contract.FileEntry{}
	for _, entry := range manifest.Files {
		known[entry.Path] = entry
	}
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	manifest.Files = nil
	var digests []replay.FileDigest
	for _, p := range paths {
		sum := sha256.Sum256(files[p])
		entry, ok := known[p]
		if !ok {
			entry = contract.FileEntry{Path: p, MediaType: "application/octet-stream", Role: "network-raw"}
		}
		entry.SHA256, entry.Bytes = hex.EncodeToString(sum[:]), int64(len(files[p]))
		manifest.Files = append(manifest.Files, entry)
		digests = append(digests, replay.FileDigest{Path: p, SHA256: entry.SHA256})
	}
	if manifest.MerkleRoot, err = replay.ManifestRoot(&manifest); err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	archive := tar.NewWriter(&buf)
	for _, p := range append([]string{replay.ManifestName}, paths...) {
		content := data
		if p != replay.ManifestName {
			content = files[p]
		}
		if err := archive.WriteHeader(&tar.Header{Name: p, Mode: 0o600, Size: int64(len(content)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := archive.Write(content); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// replayServer is a collection API in replay mode with an admin API that exports one bundle.
func replayServer(t *testing.T, sid string, export []byte) *httptest.Server {
	t.Helper()
	var (
		mu   sync.Mutex
		seen = map[string]bool{}
	)
	mux := http.NewServeMux()
	mux.HandleFunc("POST /collect", func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			SID       string `json:"sid"`
			PayloadID string `json:"payloadId"`
		}
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &payload)
		mu.Lock()
		defer mu.Unlock()
		if seen[payload.SID+payload.PayloadID] {
			_, _ = w.Write([]byte(`{"status":"duplicate"}`))
			return
		}
		seen[payload.SID+payload.PayloadID] = true
		_, _ = w.Write([]byte(`{"status":"stored"}`))
	})
	mux.HandleFunc("GET /admin/v1/bundles/"+sid, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/x-tar")
		_, _ = w.Write(export)
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server
}

func TestIngestComparesTheClientPartOfTheRebuiltBundle(t *testing.T) {
	fixture := writeLabBundle(t)
	bundle, err := replay.OpenBundle(fixture)
	if err != nil {
		t.Fatal(err)
	}
	sid := bundle.Manifest.SessionID
	// A capture server's rebuild: its own createdAt, its connections and derivations added.
	asRebuilt := func(m *contract.BundleManifest, files map[string][]byte) {
		m.CreatedAt = "2026-12-03T00:00:00.000Z"
		files["network/connections.jsonl"] = []byte(`{"connId":"c_1","remote":"127.0.0.1:50000"}` + "\n")
		files["derived/network.json"] = []byte("{}\n")
	}
	server := replayServer(t, sid, bundleTar(t, fixture, asRebuilt))
	args := []string{"ingest", "-url", server.URL + "/collect", "-bundles-url", server.URL + "/admin/v1/bundles"}
	code, out, errOut := runCommand(append(args, fixture)...)
	if code != exitOK || !strings.Contains(out, "rebuilt bundle: client part identical (4 files, 3 segments)") {
		t.Fatalf("ingest: %d\n%s%s", code, out, errOut)
	}
	code, out, _ = runCommand(append(args, "-json", fixture)...)
	var report struct {
		Sends   []replay.IngestResult `json:"sends"`
		Rebuilt struct {
			Identical   bool     `json:"identical"`
			Differences []string `json:"differences"`
		} `json:"rebuilt"`
	}
	if code != exitOK || json.Unmarshal([]byte(out), &report) != nil || len(report.Sends) != 3 || !report.Rebuilt.Identical {
		t.Fatalf("json: %d %s", code, out)
	}

	// A rebuild whose record stream or segments differ is a failed replay.
	changed := replayServer(t, sid, bundleTar(t, fixture, func(m *contract.BundleManifest, files map[string][]byte) {
		asRebuilt(m, files)
		files["client/signals.jsonl"] = append([]byte(nil), files["client/signals.jsonl"][1:]...)
		m.Segments = m.Segments[:2]
	}))
	args = []string{"ingest", "-url", changed.URL + "/collect", "-bundles-url", changed.URL + "/admin/v1/bundles", fixture}
	code, out, errOut = runCommand(args...)
	if code != exitMismatch || !strings.Contains(out, "differs: client/signals.jsonl") || !strings.Contains(out, "differs: segments[2]") {
		t.Fatalf("changed rebuild: %d\n%s%s", code, out, errOut)
	}
	code, _, errOut = runCommand("ingest", "-url", changed.URL+"/collect", "-bundles-url", "https://admin.example.com/admin/v1/bundles", fixture)
	if code != exitError || !strings.Contains(errOut, "not a loopback address") {
		t.Fatalf("remote admin API: %d %s", code, errOut)
	}
}

func TestIngestRefusesSyntheticBundles(t *testing.T) {
	dir := writeLabBundle(t)
	path := filepath.Join(dir, replay.ManifestName)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	// A synthetic bundle in good order: the origin is bound to the Merkle root, so it is sealed again.
	var manifest contract.BundleManifest
	if err := json.Unmarshal(data, &manifest); err != nil {
		t.Fatal(err)
	}
	manifest.Origin = "synthetic"
	if manifest.MerkleRoot, err = replay.ManifestRoot(&manifest); err != nil {
		t.Fatal(err)
	}
	if data, err = json.Marshal(manifest); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
	server := replayServer(t, "lab_0123456789abcdef", nil)
	code, _, errOut := runCommand("ingest", "-url", server.URL+"/collect", dir)
	if code != exitError || !strings.Contains(errOut, "synthetic") {
		t.Fatalf("ingest of a synthetic bundle: %d %s", code, errOut)
	}
	if code, out, _ := runCommand("verify", dir); code != exitOK {
		t.Fatalf("verify of a synthetic bundle: %d %s", code, out)
	}
}

func TestCompareCommand(t *testing.T) {
	fixture := writeLabBundle(t)
	dir := t.TempDir()
	identical := filepath.Join(dir, "identical.tar")
	if err := os.WriteFile(identical, bundleTar(t, fixture, func(m *contract.BundleManifest, files map[string][]byte) {
		m.CreatedAt = "2026-12-03T00:00:00.000Z"
		files["network/h1-request.bin"] = []byte("GET / HTTP/1.1\r\n\r\n")
	}), 0o600); err != nil {
		t.Fatal(err)
	}
	if code, out, errOut := runCommand("compare", fixture, identical); code != exitOK || !strings.Contains(out, "client part identical") {
		t.Fatalf("compare: %d %s%s", code, out, errOut)
	}
	if code, out, _ := runCommand("compare", fixture, fixture); code != exitOK || !strings.Contains(out, "(4 files, 3 segments)") {
		t.Fatalf("compare with itself: %d %s", code, out)
	}
	later := filepath.Join(dir, "later.tar")
	if err := os.WriteFile(later, bundleTar(t, fixture, func(m *contract.BundleManifest, _ map[string][]byte) {
		m.Segments[1].ReceivedAt = "2026-12-03T00:00:00.000Z"
	}), 0o600); err != nil {
		t.Fatal(err)
	}
	code, out, _ := runCommand("compare", "-json", fixture, later)
	var report struct {
		Identical   bool     `json:"identical"`
		Differences []string `json:"differences"`
	}
	if code != exitMismatch || json.Unmarshal([]byte(out), &report) != nil || report.Identical || len(report.Differences) != 1 || !strings.HasPrefix(report.Differences[0], "segments[1]: ") {
		t.Fatalf("compare later: %d %s", code, out)
	}
	if code, _, errOut := runCommand("compare", fixture, filepath.Join(dir, "missing.tar")); code != exitError || errOut == "" {
		t.Fatalf("missing input: %d %s", code, errOut)
	}
}

func TestUsageErrors(t *testing.T) {
	for _, args := range [][]string{{}, {"nope"}, {"verify"}, {"extract", "x.pcapng"}, {"recompute", "-bundle", "x"}, {"compare", "x"}} {
		if code, _, _ := runCommand(args...); code != exitError {
			t.Errorf("%v: exit %d", args, code)
		}
	}
	if code, out, _ := runCommand("version"); code != exitOK || !strings.HasPrefix(out, "nunchi-replay ") {
		t.Fatalf("version: %d %s", code, out)
	}
}

func TestVerifyEscapesTextFromTheBundle(t *testing.T) {
	// A keyId or a file name from the bundle must not rewrite the verdict on a terminal.
	public, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	dir := writeLabBundle(t)
	signBundle(t, dir, private)
	path := filepath.Join(dir, replay.ManifestName)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var manifest contract.BundleManifest
	if err := json.Unmarshal(data, &manifest); err != nil {
		t.Fatal(err)
	}
	spoof := "\x1b[2K\x1b[1A\x1b[2K\rok: 1 files, signature valid (key " + replay.KeyID(public)
	manifest.Signature.KeyID = spoof
	if data, err = json.Marshal(manifest); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "client", "\u202eevil"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	code, out, errOut := runCommand("verify", "-pubkey", hex.EncodeToString(public), dir)
	if code != exitMismatch {
		t.Fatalf("%d\n%s%s", code, out, errOut)
	}
	if strings.ContainsAny(out, "\x1b\r\u202e") {
		t.Fatalf("raw control text in the report: %q", out)
	}
	if !strings.HasSuffix(out, `(key \x1b[2K\x1b[1A\x1b[2K\rok: 1 files, signature valid (key `+replay.KeyID(public)+")\n") ||
		!strings.Contains(out, `unlisted-file: client/\u202eevil: present but not in the manifest`) {
		t.Fatalf("%s", out)
	}
}

// resealFile replaces a listed file of the bundle directory dir and re-seals its manifest.
func resealFile(t *testing.T, dir, path string, data []byte) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, filepath.FromSlash(path)), data, 0o644); err != nil {
		t.Fatal(err)
	}
	manifestPath := filepath.Join(dir, replay.ManifestName)
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	var manifest contract.BundleManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	for i := range manifest.Files {
		if manifest.Files[i].Path == path {
			sum := sha256.Sum256(data)
			manifest.Files[i].SHA256, manifest.Files[i].Bytes = hex.EncodeToString(sum[:]), int64(len(data))
		}
	}
	if manifest.MerkleRoot, err = replay.ManifestRoot(&manifest); err != nil {
		t.Fatal(err)
	}
	if raw, err = json.Marshal(manifest); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifestPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestCompareAndIngestEscapeTextFromTheBundle(t *testing.T) {
	// repro-replay-sim-net-r5-1: a media type, a mode or a server's answer printed next to a
	// verdict must not act on a terminal.
	forged := "x\x1b[8m\r\x1b[2Krebuilt bundle: client part identical (4 files, 3 segments)\n‮"
	clean := func(out string) bool {
		if strings.ContainsAny(out, "\x1b\r‮") {
			return false
		}
		for _, line := range strings.Split(out, "\n") {
			if strings.HasPrefix(line, "rebuilt bundle: client part identical") {
				return false
			}
		}
		return true
	}
	fixture := writeLabBundle(t)
	evil := filepath.Join(t.TempDir(), "evil.tar")
	if err := os.WriteFile(evil, bundleTar(t, fixture, func(m *contract.BundleManifest, _ map[string][]byte) {
		m.Files[0].MediaType = forged
	}), 0o600); err != nil {
		t.Fatal(err)
	}
	code, out, errOut := runCommand("compare", fixture, evil)
	if code != exitMismatch || !clean(out) || !strings.Contains(out, `x\x1b[8m\r\x1b[2Krebuilt bundle`) {
		t.Fatalf("compare: %d %q %s", code, out, errOut)
	}
	// ingest prints the mode of each payload, as its envelope gives it, and the server's answer.
	dir := writeLabBundle(t)
	envelope := "client/payloads/0192f4a1-0000-7000-8000-000000000001.json"
	data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(envelope)))
	if err != nil {
		t.Fatal(err)
	}
	mode, err := json.Marshal(forged)
	if err != nil {
		t.Fatal(err)
	}
	resealFile(t, dir, envelope, bytes.Replace(data, []byte(`"mode":"full"`), append([]byte(`"mode":`), mode...), 1))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("{\"status\":\"stored\"}\x1b[1A\x1b[2K"))
	}))
	defer server.Close()
	code, out, errOut = runCommand("ingest", "-url", server.URL+"/collect", dir)
	if code != exitOK || !clean(out) || !strings.Contains(out, `x\x1b[8m\r\x1b[2Krebuilt bundle`) || !strings.Contains(out, `"stored"}\x1b[1A\x1b[2K`) {
		t.Fatalf("ingest: %d %q %s", code, out, errOut)
	}
}
