package bundle

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

var testFiles = map[string][]byte{
	"network/tls-clienthello.bin": []byte("hello"),
	"client/signals.jsonl":        []byte("{\"id\":\"env.navigator\"}\n"),
	"derived/fingerprints.json":   []byte("{}\n"),
}

func entriesFor(paths ...string) []contract.FileEntry {
	var out []contract.FileEntry
	for _, p := range paths {
		out = append(out, contract.FileEntry{Path: p, SHA256: store.Digest(testFiles[p]), Bytes: int64(len(testFiles[p])), MediaType: "application/octet-stream", Role: RoleNetworkRaw})
	}
	return out
}

// The expected roots were computed with an independent Python implementation of the
// specification's algorithm.
func TestMerkleRootVectors(t *testing.T) {
	cases := []struct {
		paths []string
		want  string
	}{
		{[]string{"client/signals.jsonl"}, "7dbed182f596945e60d30890b5d084654a6ad4a8edad8eac2b290d4150731cd2"},
		{[]string{"network/tls-clienthello.bin", "client/signals.jsonl"}, "38c2219b1178ede2c8534925398279bb94d3067270f2781b6b97578f7d231a05"},
		{[]string{"network/tls-clienthello.bin", "derived/fingerprints.json", "client/signals.jsonl"}, "59beee93a512ae20467f625226f3c1af60c8b57fc466f2a7d63135b55b2c8043"},
	}
	for _, tc := range cases {
		root, err := MerkleRoot(entriesFor(tc.paths...))
		if err != nil {
			t.Fatal(err)
		}
		if got := bytesHex(root[:]); got != tc.want {
			t.Errorf("root(%v) = %s, want %s", tc.paths, got, tc.want)
		}
	}
	if _, err := MerkleRoot(nil); err == nil {
		t.Error("empty file list accepted")
	}
	dup := entriesFor("client/signals.jsonl", "client/signals.jsonl")
	if _, err := MerkleRoot(dup); err == nil {
		t.Error("duplicate paths accepted")
	}
}

func bytesHex(b []byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 2*len(b))
	for i, v := range b {
		out[2*i], out[2*i+1] = digits[v>>4], digits[v&15]
	}
	return string(out)
}

func signer(t *testing.T) *Signer {
	t.Helper()
	pemKey, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "key.pem")
	if err := os.WriteFile(path, pemKey, 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := LoadSigner(path)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func manifest(t *testing.T) (*contract.BundleManifest, *store.MemoryBlobs) {
	t.Helper()
	blobs := store.NewMemoryBlobs()
	for _, c := range testFiles {
		if _, err := blobs.Put(context.Background(), c); err != nil {
			t.Fatal(err)
		}
	}
	m := &contract.BundleManifest{
		BundleVersion: 1, SessionID: "s_8f2c41d0a7e94b1c", CreatedAt: "2026-12-02T09:15:01.000Z", ConsentLevel: "T1",
		SDK: contract.Build{Version: "0.0.0", BuildHash: "dev"}, Server: contract.Build{Version: "0.0.0", BuildHash: "dev"},
		RegistryVersion: "0.2.0", Collectors: []contract.CollectorRef{}, // fixed: the root covers it
		Files: entriesFor("network/tls-clienthello.bin", "derived/fingerprints.json", "client/signals.jsonl"),
	}
	return m, blobs
}

func TestSealVerifyExport(t *testing.T) {
	ctx := context.Background()
	s := signer(t)
	m, blobs := manifest(t)
	if err := Seal(m, s); err != nil {
		t.Fatal(err)
	}
	if m.Files[0].Path != "client/signals.jsonl" || m.MerkleRoot != "3f53cbfc74e1735d6d6f8ccf6732fffe7131688a67ca80aeee9022b80baecbea" {
		t.Fatalf("sealed manifest: files %v root %s", m.Files, m.MerkleRoot)
	}
	if err := VerifyManifest(m, s.Public()); err != nil {
		t.Fatal(err)
	}
	other := signer(t)
	if err := VerifyManifest(m, other.Public()); !errors.Is(err, ErrInvalid) {
		t.Errorf("verification with another key: %v", err)
	}

	dir := filepath.Join(t.TempDir(), "bundle")
	if err := ExportDir(ctx, m, blobs, dir); err != nil {
		t.Fatal(err)
	}
	got, err := ReadDir(dir, s.Public())
	if err != nil {
		t.Fatal(err)
	}
	if got.MerkleRoot != m.MerkleRoot {
		t.Errorf("round trip root %s", got.MerkleRoot)
	}
	if err := os.WriteFile(filepath.Join(dir, "network", "tls-clienthello.bin"), []byte("HELLO"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadDir(dir, s.Public()); !errors.Is(err, ErrInvalid) {
		t.Errorf("tampered bundle: %v", err)
	}
	if err := ExportDir(ctx, m, blobs, dir); err == nil {
		t.Errorf("export over an existing directory succeeded")
	}
}

func TestWriteTarIsDeterministic(t *testing.T) {
	ctx := context.Background()
	m, blobs := manifest(t)
	if err := Seal(m, nil); err != nil {
		t.Fatal(err)
	}
	var a, b bytes.Buffer
	if err := WriteTar(ctx, &a, m, blobs); err != nil {
		t.Fatal(err)
	}
	if err := WriteTar(ctx, &b, m, blobs); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(a.Bytes(), b.Bytes()) {
		t.Fatal("tar output differs between runs")
	}
	tr := tar.NewReader(&a)
	var names []string
	for {
		h, err := tr.Next()
		if err != nil {
			break
		}
		if h.ModTime.Unix() != 0 || h.Uid != 0 || h.Gid != 0 {
			t.Errorf("%s: mtime %v uid %d gid %d", h.Name, h.ModTime, h.Uid, h.Gid)
		}
		names = append(names, h.Name)
	}
	want := []string{"manifest.json", "client/signals.jsonl", "derived/fingerprints.json", "network/tls-clienthello.bin"}
	if len(names) != len(want) {
		t.Fatalf("entries %v", names)
	}
	for i := range want {
		if names[i] != want[i] {
			t.Errorf("entry %d = %s, want %s", i, names[i], want[i])
		}
	}
}

func TestValidPath(t *testing.T) {
	for _, ok := range []string{"client/signals.jsonl", "network/tls-clienthello-2.bin", "client/blobs/ab.f32"} {
		if !ValidPath(ok) {
			t.Errorf("%s rejected", ok)
		}
	}
	for _, bad := range []string{"manifest.json", "client/../etc/passwd", "network//x", "network/./x", "other/x", "client/a b"} {
		if ValidPath(bad) {
			t.Errorf("%s accepted", bad)
		}
	}
}

func TestPublicKeyPEMRoundTrip(t *testing.T) {
	s := signer(t)
	p, err := PublicKeyPEM(s.Public())
	if err != nil {
		t.Fatal(err)
	}
	pub, err := ParsePublicKeyPEM(p)
	if err != nil || !pub.Equal(ed25519.PublicKey(s.Public())) {
		t.Fatalf("round trip: %v", err)
	}
}

// A signed bundle whose manifest fields were edited fails verification: the metadata leaf binds
// every field to the Merkle root (review finding server-store-bundle-7).
func TestSealCoversManifestFields(t *testing.T) {
	ctx := context.Background()
	s := signer(t)
	m, blobs := manifest(t)
	m.Origin, m.RetainUntil = "visitor", "2026-12-02T10:15:01.000Z"
	if err := Seal(m, s); err != nil {
		t.Fatal(err)
	}
	forgeries := map[string]func(*contract.BundleManifest){
		"sessionId":    func(m *contract.BundleManifest) { m.SessionID = "s_ffffffffffffffff" },
		"createdAt":    func(m *contract.BundleManifest) { m.CreatedAt = "2020-01-01T00:00:00.000Z" },
		"origin":       func(m *contract.BundleManifest) { m.Origin = "lab" },
		"consentLevel": func(m *contract.BundleManifest) { m.ConsentLevel = "T3" },
		"retainUntil":  func(m *contract.BundleManifest) { m.RetainUntil = "2099-01-01T00:00:00.000Z" },
		"role":         func(m *contract.BundleManifest) { m.Files[0].Role = RoleDerivedCache },
		"mediaType":    func(m *contract.BundleManifest) { m.Files[1].MediaType = "text/plain" },
		"segments": func(m *contract.BundleManifest) {
			m.Segments = append(m.Segments, contract.Segment{PayloadID: "0192f4a1-7b3c-7e2d-9a10-000000000001", Mode: "full", ReceivedAt: m.CreatedAt})
		},
	}
	for name, forge := range forgeries {
		dir := filepath.Join(t.TempDir(), "bundle")
		if err := ExportDir(ctx, m, blobs, dir); err != nil {
			t.Fatal(err)
		}
		forged := *m
		forged.Files = append([]contract.FileEntry(nil), m.Files...)
		forge(&forged)
		data, err := EncodeManifest(&forged)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "manifest.json"), data, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := ReadDir(dir, s.Public()); !errors.Is(err, ErrInvalid) {
			t.Errorf("forged %s: %v", name, err)
		}
		if _, err := ReadDir(dir, nil); !errors.Is(err, ErrInvalid) {
			t.Errorf("forged %s, unsigned check: %v", name, err)
		}
	}
	dir := filepath.Join(t.TempDir(), "bundle")
	if err := ExportDir(ctx, m, blobs, dir); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadDir(dir, s.Public()); err != nil {
		t.Errorf("the untouched bundle: %v", err)
	}
}

// A signed manifest whose text another reader could read differently is refused: it repeats a
// member, spells one in other letters, or goes on after the manifest (contracts-bundle-r6-1).
func TestManifestTextIsWhatIsSigned(t *testing.T) {
	ctx := context.Background()
	s := signer(t)
	m, blobs := manifest(t)
	m.Env = json.RawMessage(`{"a":{"A":1,"a":2},"list":[{"x":1},{"x":2}]}`)
	if err := Seal(m, s); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "bundle")
	if err := ExportDir(ctx, m, blobs, dir); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "manifest.json")
	text, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, old, new string
		ok             bool
	}{
		{"as written", "", "", true},
		{"with other white space", "{", " {\n", true},
		{"a repeated member first", "{", `{"sessionId":"s_someoneelse00000","consentLevel":"T4",`, false},
		{"repeated lists", "{", `{"files":[],"merkleRoot":"00",`, false},
		{"a repeated member with the same value", "{", `{"bundleVersion":1,`, false},
		{"a repeated member spelled with an escape", "{", `{"\u0073essionId":"s_someoneelse00000",`, false},
		{"a repeated member of a file", `"mediaType":`, `"mediaType":"text/plain","mediaType":`, false},
		{"a repeated member of the environment", `{"x":2}`, `{"x":3,"x":2}`, false},
		{"a name in other letters", `"sessionId":`, `"SessionID":`, false},
		{"another spelling beside a name", "{", `{"SESSIONID":"s_someoneelse00000",`, false},
		{"an unknown member", "{", `{"note":1,`, false},
		{"a second value", "\n", "\n{}\n", false},
	} {
		forged := text
		if tc.old != "" {
			forged = bytes.Replace(text, []byte(tc.old), []byte(tc.new), 1)
			if bytes.Equal(forged, text) {
				t.Fatalf("%s: the text has no %q", tc.name, tc.old)
			}
		}
		if err := os.WriteFile(path, forged, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := ReadDir(dir, s.Public()); tc.ok && err != nil || !tc.ok && !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", tc.name, err)
		}
	}
}
