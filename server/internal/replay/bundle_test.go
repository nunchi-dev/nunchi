package replay

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

func leaf(path string, data []byte) []byte {
	digest := sha256.Sum256(data)
	h := sha256.New()
	h.Write([]byte{0})
	h.Write([]byte(path))
	h.Write([]byte{0})
	h.Write(digest[:])
	return h.Sum(nil)
}

func node(left, right []byte) []byte {
	h := sha256.New()
	h.Write([]byte{1})
	h.Write(left)
	h.Write(right)
	return h.Sum(nil)
}

func digestOf(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func TestMerkleRootFollowsTheSpec(t *testing.T) {
	files := map[string][]byte{"network/c": []byte("3"), "client/a": []byte("1"), "client/b": []byte("2")}
	var digests []FileDigest
	for p, data := range files {
		digests = append(digests, FileDigest{Path: p, SHA256: digestOf(data)})
	}
	got, err := MerkleRoot(digests)
	if err != nil {
		t.Fatal(err)
	}
	want := node(node(leaf("client/a", files["client/a"]), leaf("client/b", files["client/b"])), leaf("network/c", files["network/c"]))
	if got != hex.EncodeToString(want) {
		t.Fatalf("root %s, want %x", got, want)
	}
	single, _ := MerkleRoot(digests[:1])
	if single != hex.EncodeToString(leaf(digests[0].Path, files[digests[0].Path])) {
		t.Fatal("a one-file bundle's root is its leaf")
	}
	if _, err := MerkleRoot(append(digests, digests[0])); err == nil {
		t.Fatal("duplicate paths must fail")
	}
	if _, err := MerkleRoot(nil); err == nil {
		t.Fatal("empty file lists must fail")
	}
}

func TestVerifyDetectsTampering(t *testing.T) {
	bundle := writeBundle(t, map[string][]byte{
		"client/signals.jsonl":        []byte("{}\n"),
		"network/tls-clienthello.bin": []byte{1, 2, 3},
		"network/h1-request.bin":      []byte("GET"),
	}, nil, nil)
	if report := bundle.Verify(nil); !report.OK() || report.MerkleRoot != bundle.Manifest.MerkleRoot {
		t.Fatalf("fresh bundle: %+v", report)
	}
	_ = os.WriteFile(filepath.Join(bundle.Root, "client", "signals.jsonl"), []byte("{} \n"), 0o644)
	_ = os.WriteFile(filepath.Join(bundle.Root, "network", "extra.bin"), []byte("x"), 0o644)
	_ = os.Remove(filepath.Join(bundle.Root, "network", "tls-clienthello.bin"))
	// The same size, other content: a file of another size is not read, its size already tells.
	_ = os.WriteFile(filepath.Join(bundle.Root, "network", "h1-request.bin"), []byte("PUT"), 0o644)
	kinds := map[string]bool{}
	for _, problem := range bundle.Verify(nil).Problems {
		kinds[problem.Kind] = true
	}
	for _, kind := range []string{"size-mismatch", "digest-mismatch", "unlisted-file", "missing-file"} {
		if !kinds[kind] {
			t.Errorf("missing %s in %v", kind, kinds)
		}
	}
}

// rfc8032KeyID is the keyId of the public key of RFC 8032's first Ed25519 test vector
// (d75a9801...f707511a). The Python tool checks the same value (test_key_id_follows_the_spec).
const rfc8032KeyID = "21fe31dfa154a261"

func TestKeyIDFollowsTheSpec(t *testing.T) {
	public, err := hex.DecodeString("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
	if err != nil {
		t.Fatal(err)
	}
	if id := KeyID(public); id != rfc8032KeyID {
		t.Fatalf("KeyID %s, want %s", id, rfc8032KeyID)
	}
}

func TestVerifyChecksTheMerkleRootAndSignature(t *testing.T) {
	public, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	files := map[string][]byte{"client/signals.jsonl": []byte("{}\n")}
	bundle := writeBundle(t, files, nil, func(m *contract.BundleManifest) {
		root, _ := hex.DecodeString(m.MerkleRoot)
		m.Signature = &contract.Signature{Alg: "ed25519", KeyID: KeyID(public), Value: base64.StdEncoding.EncodeToString(ed25519.Sign(private, root))}
	})
	if report := bundle.Verify(public); !report.OK() || report.Signature != "valid" || report.KeyID != KeyID(public) {
		t.Fatalf("signed bundle: %+v", report)
	}
	if report := bundle.Verify(nil); report.Signature != "unchecked" || !report.OK() || report.KeyID != KeyID(public) {
		t.Fatalf("without a key: %+v", report)
	}
	// The signature names its key: a bundle signed by a key the verifier does not hold is reported
	// as such, not as a bad signature.
	other, _, _ := ed25519.GenerateKey(nil)
	if report := bundle.Verify(other); report.OK() || report.Signature != "unknown-key" ||
		report.Problems[0].Kind != "signature-unknown-key" || !strings.Contains(report.Problems[0].Detail, KeyID(public)) {
		t.Fatalf("another key: %+v", report)
	}
	// A signature that names the key but was made by another one is invalid.
	forged := writeBundle(t, files, nil, func(m *contract.BundleManifest) {
		root, _ := hex.DecodeString(m.MerkleRoot)
		_, stranger, _ := ed25519.GenerateKey(nil)
		m.Signature = &contract.Signature{Alg: "ed25519", KeyID: KeyID(public), Value: base64.StdEncoding.EncodeToString(ed25519.Sign(stranger, root))}
	})
	if report := forged.Verify(public); report.OK() || report.Signature != "invalid" || report.Problems[0].Kind != "signature-invalid" {
		t.Fatalf("forged signature: %+v", report)
	}
	// A bundle that is unsigned, or whose signature was stripped after tampering, fails as soon as
	// a key is given; without a key the signature stays optional.
	unsigned := writeBundle(t, map[string][]byte{"client/signals.jsonl": []byte("{\"tampered\":true}\n")}, nil, nil)
	if report := unsigned.Verify(public); report.OK() || report.Signature != "missing" || report.Problems[0].Kind != "signature-missing" {
		t.Fatalf("unsigned with a key: %+v", report)
	}
	if report := unsigned.Verify(nil); !report.OK() || report.Signature != "absent" {
		t.Fatalf("unsigned without a key: %+v", report)
	}
	wrongRoot := writeBundle(t, files, nil, func(m *contract.BundleManifest) { m.MerkleRoot = digestOf([]byte("x")) })
	if report := wrongRoot.Verify(nil); report.OK() || report.Problems[0].Kind != "merkle-mismatch" {
		t.Fatalf("wrong root: %+v", report)
	}
}

func TestReadFileRefusesUnlistedAndInvalidPaths(t *testing.T) {
	bundle := writeBundle(t, map[string][]byte{"client/signals.jsonl": []byte("{}\n")}, nil, nil)
	for _, p := range []string{"manifest.json", "client/../manifest.json", "client/./signals.jsonl", "other/x", "client/missing"} {
		if _, err := bundle.ReadFile(p); err == nil {
			t.Errorf("ReadFile(%q) succeeded", p)
		}
	}
}

const testPayloadID = "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b"

func TestPayloadIDsAreLowercaseUUIDs(t *testing.T) {
	if !ValidPayloadID(testPayloadID) {
		t.Fatal("canonical id refused")
	}
	for _, id := range []string{
		strings.ToUpper(testPayloadID), testPayloadID[:33] + "A0b", "urn:uuid:" + testPayloadID,
		"{" + testPayloadID + "}", strings.ReplaceAll(testPayloadID, "-", ""), testPayloadID + "\n", "",
	} {
		if ValidPayloadID(id) {
			t.Errorf("%q accepted", id)
		}
	}
}

func problemsOf(report VerifyReport) []string {
	var problems []string
	for _, problem := range report.Problems {
		problems = append(problems, problem.Kind+" "+problem.Path)
	}
	return problems
}

func TestVerifyReportsPayloadIDsInAnotherSpelling(t *testing.T) {
	upper := strings.ToUpper(testPayloadID)
	bundle := writeBundle(t, map[string][]byte{
		"client/payloads/" + upper + ".json": []byte(`{"payloadId":"` + testPayloadID + `"}`),
		"client/signals.jsonl":               []byte("{}\n"),
	}, nil, func(m *contract.BundleManifest) {
		m.Segments = []contract.Segment{{PayloadID: upper, Mode: "full", ReceivedAt: "2026-12-02T09:15:00.000Z"}}
	})
	want := []string{"bad-payload-id client/payloads/" + upper + ".json", "bad-payload-id manifest.json"}
	if got := problemsOf(bundle.Verify(nil)); !slices.Equal(got, want) {
		t.Fatalf("problems %v, want %v", got, want)
	}
	// Such a segment is not replayed either.
	if _, err := StoredPayloads(bundle); err == nil || !strings.Contains(err.Error(), "lowercase UUID") {
		t.Fatalf("replaying an upper-case id: %v", err)
	}
}

func TestVerifyReportsPathsThatDifferOnlyInLetterCase(t *testing.T) {
	bundle := writeBundle(t, map[string][]byte{"network/h1-request.bin": []byte("GET /")}, nil, func(m *contract.BundleManifest) {
		twin := m.Files[0]
		twin.Path = "network/H1-request.bin"
		m.Files = append(m.Files, twin)
	})
	// A second file on a case-sensitive file system, the same file on a case-insensitive one.
	if err := os.WriteFile(filepath.Join(bundle.Root, "network", "H1-request.bin"), []byte("GET /"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, want := problemsOf(bundle.Verify(nil)), []string{"case-collision network/H1-request.bin"}; !slices.Equal(got, want) {
		t.Fatalf("problems %v, want %v", got, want)
	}
}

func TestEnvelopesHoldThePayloadTheyAreNamedAfter(t *testing.T) {
	other := "0192f4a1-7b3c-7e2d-9a10-000000000000"
	bundle := writeBundle(t, map[string][]byte{
		"client/payloads/" + testPayloadID + ".json": []byte(`{"payloadId":"` + other + `"}`),
	}, nil, func(m *contract.BundleManifest) {
		m.Segments = []contract.Segment{{PayloadID: testPayloadID, Mode: "heartbeat", ReceivedAt: "2026-12-02T09:15:00.000Z"}}
	})
	if got, want := problemsOf(bundle.Verify(nil)), []string{"bad-payload client/payloads/" + testPayloadID + ".json"}; !slices.Equal(got, want) {
		t.Fatalf("problems %v, want %v", got, want)
	}
	if _, err := StoredPayloads(bundle); err == nil || !strings.Contains(err.Error(), "holds payloadId") {
		t.Fatalf("misnamed envelope: %v", err)
	}
}

// The capture server's vector (track W3, server/internal/bundle/bundle_test.go): three files and the
// metadata leaf.
func w3Manifest() *contract.BundleManifest {
	files := map[string][]byte{
		"network/tls-clienthello.bin": []byte("hello"),
		"client/signals.jsonl":        []byte("{\"id\":\"env.navigator\"}\n"),
		"derived/fingerprints.json":   []byte("{}\n"),
	}
	m := &contract.BundleManifest{
		BundleVersion: 1, SessionID: "s_8f2c41d0a7e94b1c", CreatedAt: "2026-12-02T09:15:01.000Z", ConsentLevel: "T1",
		SDK: contract.Build{Version: "0.0.0", BuildHash: "dev"}, Server: contract.Build{Version: "0.0.0", BuildHash: "dev"},
		RegistryVersion: "0.2.0", Collectors: []contract.CollectorRef{},
	}
	for _, p := range []string{"client/signals.jsonl", "derived/fingerprints.json", "network/tls-clienthello.bin"} {
		m.Files = append(m.Files, contract.FileEntry{Path: p, SHA256: digestOf(files[p]), MediaType: "application/octet-stream", Bytes: int64(len(files[p])), Role: "network-raw"})
	}
	return m
}

func TestTheRootBindsTheManifestThroughAMetadataLeaf(t *testing.T) {
	m := w3Manifest()
	root, err := ManifestRoot(m)
	if err != nil {
		t.Fatal(err)
	}
	if want := "3f53cbfc74e1735d6d6f8ccf6732fffe7131688a67ca80aeee9022b80baecbea"; root != want {
		t.Fatalf("root %s, want %s", root, want)
	}
	data, _ := json.Marshal(m)
	var fields map[string]any
	_ = json.Unmarshal(data, &fields)
	if meta, _ := MetadataDigest(fields); meta != "5ec370a140c7aafe94d9c0e7fb9219132f8cba65a0b09302b4734a3b61c9fde7" {
		t.Fatalf("metadata digest %s", meta)
	}
	// merkleRoot and signature are not part of the metadata leaf.
	m.MerkleRoot, m.Signature = root, &contract.Signature{Alg: "ed25519", KeyID: rfc8032KeyID, Value: "AA=="}
	if again, _ := ManifestRoot(m); again != root {
		t.Fatalf("root with merkleRoot and signature set: %s", again)
	}
}

func TestVerifyDetectsEditedManifestFields(t *testing.T) {
	forgeries := map[string]func(map[string]any){
		"sessionId": func(m map[string]any) { m["sessionId"] = "lab_ffffffffffffffff" },
		"createdAt": func(m map[string]any) { m["createdAt"] = "2020-01-01T00:00:00.000Z" },
		"origin":    func(m map[string]any) { m["origin"] = "visitor"; m["retainUntil"] = "2099-01-01T00:00:00.000Z" },
		"consent":   func(m map[string]any) { m["consentLevel"] = "T3" },
		"role":      func(m map[string]any) { m["files"].([]any)[0].(map[string]any)["role"] = "derived-cache" },
		"mediaType": func(m map[string]any) { m["files"].([]any)[0].(map[string]any)["mediaType"] = "text/plain" },
	}
	for name, forge := range forgeries {
		bundle := writeBundle(t, map[string][]byte{"client/signals.jsonl": []byte("{}\n")}, nil, nil)
		path := filepath.Join(bundle.Root, ManifestName)
		data, _ := os.ReadFile(path)
		var fields map[string]any
		if err := json.Unmarshal(data, &fields); err != nil {
			t.Fatal(err)
		}
		forge(fields) // every file and digest stays as it was
		data, _ = json.Marshal(fields)
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatal(err)
		}
		forged, err := OpenBundle(bundle.Root)
		if err != nil {
			t.Fatal(err)
		}
		if got := problemsOf(forged.Verify(nil)); !slices.Equal(got, []string{"merkle-mismatch manifest.json"}) {
			t.Errorf("forged %s: %v", name, got)
		}
	}
}

func TestJSONNestedDeeperThan64LevelsIsMalformed(t *testing.T) {
	deep := func(levels int) string { return strings.Repeat("[", levels) + strings.Repeat("]", levels) }
	for _, ok := range []string{
		deep(MaxJSONDepth),
		`{"a":"` + strings.Repeat("[", 500) + `\"` + `"}`, // brackets and an escaped quote inside a string
	} {
		if err := checkJSONDepth([]byte(ok)); err != nil {
			t.Errorf("%.40s: %v", ok, err)
		}
	}
	for _, bad := range []string{deep(MaxJSONDepth + 1), deep(1_000_000), `["\\", ` + deep(MaxJSONDepth) + `]`} {
		if err := checkJSONDepth([]byte(bad)); err == nil || !strings.Contains(err.Error(), "deeper than 64") {
			t.Errorf("%.40s: %v", bad, err)
		}
	}
	bundle := writeBundle(t, map[string][]byte{"client/signals.jsonl": []byte("{}\n")}, nil, nil)
	if err := os.WriteFile(filepath.Join(bundle.Root, ManifestName), []byte(`{"x":`+deep(1_000_000)+`}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenBundle(bundle.Root); err == nil || !strings.Contains(err.Error(), "deeper than 64") {
		t.Fatalf("deep manifest: %v", err)
	}
	envelope := "client/payloads/" + testPayloadID + ".json"
	deepPayload := writeBundle(t, map[string][]byte{envelope: []byte(`{"payloadId":"` + testPayloadID + `","raw":` + deep(MaxJSONDepth) + `}`)}, nil, func(m *contract.BundleManifest) {
		m.Segments = []contract.Segment{{PayloadID: testPayloadID, Mode: "full", ReceivedAt: "2026-12-02T09:15:00.000Z"}}
	})
	if _, err := StoredPayloads(deepPayload); err == nil || !strings.Contains(err.Error(), "deeper than 64") {
		t.Fatalf("deep envelope: %v", err)
	}
}

// The Merkle root binds the manifest through its decoded fields, so manifest text that encoding/json
// would decode with loss (a lone surrogate or invalid UTF-8 becomes U+FFFD) or stop reading early
// (a second value) must be refused: it would otherwise get the sealed root and signature.
func TestManifestTextMustDecodeWithoutLoss(t *testing.T) {
	sealed := writeBundle(t, map[string][]byte{"client/signals.jsonl": []byte("{}\n")}, nil, func(m *contract.BundleManifest) {
		m.Env = json.RawMessage(`{"userAgent":"ua ` + "\ufffd" + `"}`)
	})
	path := filepath.Join(sealed.Root, ManifestName)
	original, err := os.ReadFile(path)
	if err != nil || !bytes.Contains(original, []byte("\ufffd")) {
		t.Fatalf("sealed manifest without U+FFFD: %v", err)
	}
	replace := func(with string) []byte { return bytes.Replace(original, []byte("\ufffd"), []byte(with), 1) }
	for _, c := range []struct {
		name     string
		manifest []byte
		refusal  string // empty: the bundle opens and verifies
	}{
		{"U+FFFD escaped", replace(`\ufffd`), ""},
		{"whitespace after the manifest", append(slices.Clone(original), " \t\r\n"...), ""},
		{"lone surrogate escape", replace(`\ud800`), "unpaired surrogate escape \\ud800"},
		{"invalid UTF-8", replace("\xff"), "not valid UTF-8"},
		{"UTF-8-encoded surrogate", replace("\xed\xa0\x80"), "not valid UTF-8"},
		{"a second value", append(slices.Clone(original), `{"origin":"visitor"}`...), "trailing data"},
	} {
		if err := os.WriteFile(path, c.manifest, 0o644); err != nil {
			t.Fatal(err)
		}
		bundle, err := OpenBundle(sealed.Root)
		switch {
		case c.refusal == "" && err != nil:
			t.Errorf("%s: %v", c.name, err)
		case c.refusal == "" && !bundle.Verify(nil).OK():
			t.Errorf("%s: %v", c.name, bundle.Verify(nil).Problems)
		case c.refusal != "" && (err == nil || !strings.Contains(err.Error(), c.refusal)):
			t.Errorf("%s: want %q, got %v", c.name, c.refusal, err)
		}
		// An exported archive is decoded the same way.
		files := map[string][]byte{"client/signals.jsonl": []byte("{}\n")}
		_, err = ReadTarManifest(bytes.NewReader(writeTar(t, c.manifest, files)), "archive")
		if (c.refusal == "") != (err == nil) || (err != nil && !strings.Contains(err.Error(), c.refusal)) {
			t.Errorf("%s in an archive: want %q, got %v", c.name, c.refusal, err)
		}
	}
	// Envelopes are sent again as the canonical JSON of what they decode to.
	envelope := "client/payloads/" + testPayloadID + ".json"
	for text, refusal := range map[string]string{
		`{"payloadId":"` + testPayloadID + `","raw":"\ud800"}`:         "unpaired surrogate escape",
		`{"payloadId":"` + testPayloadID + `"}` + `{"raw":"replaced"}`: "trailing data",
	} {
		bundle := writeBundle(t, map[string][]byte{envelope: []byte(text)}, nil, func(m *contract.BundleManifest) {
			m.Segments = []contract.Segment{{PayloadID: testPayloadID, Mode: "full", ReceivedAt: "2026-12-02T09:15:00.000Z"}}
		})
		if _, err := StoredPayloads(bundle); err == nil || !strings.Contains(err.Error(), refusal) {
			t.Errorf("envelope %s: want %q, got %v", text, refusal, err)
		}
	}
}

// manifestTextVectors are edits of one sealed manifest that this package and the Python tool
// must judge alike (repro/python/tests/manifest_text.py writes them).
type manifestTextVectors struct {
	Files    map[string]string `json:"files"`
	Manifest string            `json:"manifest"`
	Cases    []struct {
		Name         string `json:"name"`
		Find         string `json:"find"`
		Replace      string `json:"replace"`
		ReplaceBytes string `json:"replaceBytes"`
		Append       string `json:"append"`
		Prepend      string `json:"prepend"`
		Accept       bool   `json:"accept"`
		OmitFiles    bool   `json:"omitFiles"`
		MerkleRoot   string `json:"merkleRoot"`
		// Files and Manifest, when set, are the case's own bundle, with a payload envelope.
		Files    map[string]string `json:"files"`
		Manifest string            `json:"manifest"`
	} `json:"cases"`
}

func TestManifestTextIsJudgedLikeThePythonTool(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "repro", "fixtures", "manifest-text.vectors.json"))
	if err != nil {
		t.Skipf("manifest text vectors not available: %v", err)
	}
	var vectors manifestTextVectors
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	if len(vectors.Cases) == 0 {
		t.Fatal("no cases")
	}
	var sealed struct {
		MerkleRoot string `json:"merkleRoot"`
	}
	if err := json.Unmarshal([]byte(vectors.Manifest), &sealed); err != nil {
		t.Fatal(err)
	}
	for _, c := range vectors.Cases {
		t.Run(c.Name, func(t *testing.T) {
			root := t.TempDir()
			files, text := vectors.Files, vectors.Manifest
			if c.Manifest != "" {
				files, text = c.Files, c.Manifest
			}
			if c.OmitFiles {
				files = nil
			}
			for p, content := range files {
				target := filepath.Join(root, filepath.FromSlash(p))
				if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(target, []byte(content), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			manifest := []byte(text)
			if c.Find != "" {
				if !bytes.Contains(manifest, []byte(c.Find)) {
					t.Fatalf("%q is not in the manifest", c.Find)
				}
				replacement := []byte(c.Replace)
				if c.ReplaceBytes != "" {
					decoded, err := hex.DecodeString(c.ReplaceBytes)
					if err != nil {
						t.Fatal(err)
					}
					replacement = decoded
				}
				manifest = bytes.Replace(manifest, []byte(c.Find), replacement, 1)
			}
			if c.MerkleRoot != "" {
				// Re-sealed: the edit is the manifest's only defect.
				stated := []byte(`"merkleRoot":"` + sealed.MerkleRoot + `"`)
				if !bytes.Contains(manifest, stated) {
					t.Fatal("the edit removed the stated root")
				}
				manifest = bytes.Replace(manifest, stated, []byte(`"merkleRoot":"`+c.MerkleRoot+`"`), 1)
			}
			manifest = append([]byte(c.Prepend), append(manifest, c.Append...)...)
			if err := os.WriteFile(filepath.Join(root, ManifestName), manifest, 0o644); err != nil {
				t.Fatal(err)
			}
			bundle, err := OpenBundle(root)
			accepted := err == nil && bundle.Verify(nil).OK()
			if accepted != c.Accept {
				detail := any(err)
				if err == nil {
					detail = bundle.Verify(nil).Problems
				}
				t.Errorf("accepted %v, the Python tool %v: %v", accepted, c.Accept, detail)
			}
		})
	}
}

func TestLabFixtureVerifiesLikeThePythonTool(t *testing.T) {
	bundle, err := OpenBundle(labFixture(t))
	if err != nil {
		t.Fatal(err)
	}
	report := bundle.Verify(nil)
	if !report.OK() {
		t.Fatalf("lab fixture: %v", report.Problems)
	}
	if len(bundle.Manifest.Segments) != 3 {
		t.Fatalf("segments: %d", len(bundle.Manifest.Segments))
	}
}

func TestBundleJSONFilesHoldAtMost64MiB(t *testing.T) {
	if MaxJSONFileBytes != 64<<20 {
		t.Fatalf("MaxJSONFileBytes is %d", MaxJSONFileBytes)
	}
	fits := append(bytes.Repeat([]byte(" "), MaxJSONFileBytes-1), '1')
	var value any
	if err := decodeJSON(fits, &value, nil); err != nil {
		t.Fatalf("%d bytes: %v", len(fits), err)
	}
	if err := decodeJSON(append(fits, ' '), &value, nil); err == nil || !strings.Contains(err.Error(), "more than the 67108864 bytes") {
		t.Fatalf("%d bytes: %v", len(fits)+1, err)
	}
	bundle := writeBundle(t, map[string][]byte{"client/signals.jsonl": []byte("{}\n")}, nil, nil)
	if err := os.Truncate(filepath.Join(bundle.Root, ManifestName), MaxJSONFileBytes+1); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenBundle(bundle.Root); err == nil || !strings.Contains(err.Error(), "more than the") {
		t.Fatalf("a manifest of %d bytes: %v", MaxJSONFileBytes+1, err)
	}
}

func TestRepeatedMemberNamesAreRefused(t *testing.T) {
	// Bundle JSON is I-JSON. encoding/json keeps the last copy of a repeated member in a map but
	// merges the copies into a struct, so the metadata leaf and the tools would read different
	// values (repro-replay-sim-net-r4-1).
	for _, text := range []string{`{"a":1,"a":1}`, `{"a":1,"\u0061":2}`, `[{"x":{"b":[],"b":{}}}]`} {
		var value any
		if err := decodeJSON([]byte(text), &value, nil); err == nil || !strings.Contains(err.Error(), "appears more than once") {
			t.Errorf("%s: %v", text, err)
		}
	}
	var value any
	if err := decodeJSON([]byte(`{"a":{"a":1},"b":[{"a":2},{"a":3}],"c":1e400}`), &value, nil); err == nil || strings.Contains(err.Error(), "more than once") {
		t.Fatalf("names in different objects are not repeats: %v", err)
	}
	if err := decodeJSON([]byte(`{"a":{"a":1},"b":[{"a":2},{"a":3}]}`), &value, nil); err != nil {
		t.Fatal(err)
	}
	files := map[string][]byte{"client/signals.jsonl": []byte("{}\n")}
	bundle := writeBundle(t, files, nil, nil)
	path := filepath.Join(bundle.Root, ManifestName)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	// The finding's edit: an earlier copy of files whose entry claims two occurrences.
	entry := bundle.Manifest.Files[0]
	entry.Occurrences = 2
	earlier, err := json.Marshal([]contract.FileEntry{entry})
	if err != nil {
		t.Fatal(err)
	}
	edited := append([]byte(`{"files":`+string(earlier)+`,`), data[1:]...)
	if err := os.WriteFile(path, edited, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenBundle(bundle.Root); err == nil || !strings.Contains(err.Error(), `member "files" appears more than once`) {
		t.Fatalf("a repeated files member: %v", err)
	}
}

func TestManifestMemberNamesAreSpelledAsTheContractSpellsThem(t *testing.T) {
	// encoding/json matches "ALG" to the alg field; the schema and the Python tool refuse it
	// (repro-replay-sim-net-r4-2).
	files := map[string][]byte{"client/signals.jsonl": []byte("{}\n")}
	const signature = `"signature":{"alg":"ed25519","keyId":"0123456789abcdef","value":"AAAA"},"merkleRoot"`
	for _, c := range []struct{ find, replace, name string }{
		{`"merkleRoot"`, `"signature":{"ALG":"ed25519","KeyId":"0123456789abcdef","VALUE":"AAAA"},"merkleRoot"`, "ALG"},
		{`"merkleRoot"`, `"signature":{"alg":"ed25519","keyID":"0123456789abcdef","value":"AAAA"},"merkleRoot"`, "keyID"},
		{`"files"`, `"Files"`, "Files"},
		{`"sha256"`, `"SHA256"`, "SHA256"},
		{`"sessionId"`, `"sessionID"`, "sessionID"},
	} {
		bundle := writeBundle(t, files, nil, nil)
		path := filepath.Join(bundle.Root, ManifestName)
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, bytes.Replace(data, []byte(c.find), []byte(c.replace), 1), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := OpenBundle(bundle.Root); err == nil || !strings.Contains(err.Error(), `member "`+c.name+`" is not spelled`) {
			t.Errorf("%s: %v", c.name, err)
		}
	}
	// The contract's spelling opens, and free-form content (env) keeps whatever names it has.
	bundle := writeBundle(t, files, nil, func(m *contract.BundleManifest) {
		m.Env = json.RawMessage(`{"Navigator":{"UserAgent":"ua"}}`)
		m.Algorithms = map[string]string{"JA3": "ja3-v1"}
	})
	path := filepath.Join(bundle.Root, ManifestName)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, bytes.Replace(data, []byte(`"merkleRoot"`), []byte(signature), 1), 0o644); err != nil {
		t.Fatal(err)
	}
	opened, err := OpenBundle(bundle.Root)
	if err != nil {
		t.Fatal(err)
	}
	if report := opened.Verify(nil); !report.OK() || report.Signature != "unchecked" {
		t.Fatalf("%+v", report)
	}
}

func TestVerifyBindsTheMetadataWhenNoListedPathIsUsable(t *testing.T) {
	// The root is computed with the metadata leaf even when every listed path is refused, so the
	// stated root never stands for metadata it does not cover.
	bundle := writeBundle(t, map[string][]byte{"client/signals.jsonl": []byte("{}\n")}, nil, nil)
	path := filepath.Join(bundle.Root, ManifestName)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	edited := bytes.Replace(data, []byte(`"client/signals.jsonl"`), []byte(`"../client/signals.jsonl"`), 1)
	if bytes.Equal(edited, data) {
		t.Fatal("the manifest does not name client/signals.jsonl")
	}
	if err := os.WriteFile(path, edited, 0o644); err != nil {
		t.Fatal(err)
	}
	opened, err := OpenBundle(bundle.Root)
	if err != nil {
		t.Fatal(err)
	}
	report := opened.Verify(nil)
	kinds := map[string]bool{}
	for _, problem := range report.Problems {
		kinds[problem.Kind] = true
	}
	if !kinds["bad-path"] || !kinds["merkle-mismatch"] || report.MerkleRoot == "" || report.OK() {
		t.Fatalf("%+v", report)
	}
}
