package replay

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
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
	}, nil, nil)
	if report := bundle.Verify(nil); !report.OK() || report.MerkleRoot != bundle.Manifest.MerkleRoot {
		t.Fatalf("fresh bundle: %+v", report)
	}
	_ = os.WriteFile(filepath.Join(bundle.Root, "client", "signals.jsonl"), []byte("{} \n"), 0o644)
	_ = os.WriteFile(filepath.Join(bundle.Root, "network", "extra.bin"), []byte("x"), 0o644)
	_ = os.Remove(filepath.Join(bundle.Root, "network", "tls-clienthello.bin"))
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

func TestVerifyChecksTheMerkleRootAndSignature(t *testing.T) {
	public, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	files := map[string][]byte{"client/signals.jsonl": []byte("{}\n")}
	bundle := writeBundle(t, files, nil, func(m *contract.BundleManifest) {
		root, _ := hex.DecodeString(m.MerkleRoot)
		m.Signature = &contract.Signature{Alg: "ed25519", KeyID: "test", Value: base64.StdEncoding.EncodeToString(ed25519.Sign(private, root))}
	})
	if report := bundle.Verify(public); !report.OK() || report.Signature != "valid" {
		t.Fatalf("signed bundle: %+v", report)
	}
	if report := bundle.Verify(nil); report.Signature != "unchecked" || !report.OK() {
		t.Fatalf("without a key: %+v", report)
	}
	other, _, _ := ed25519.GenerateKey(nil)
	if report := bundle.Verify(other); report.OK() || report.Signature != "invalid" {
		t.Fatalf("wrong key: %+v", report)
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
		"client/payloads/" + upper + ".json": []byte(`{"payloadId":"` + upper + `"}`),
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
		m.MerkleRoot, _ = MerkleRoot([]FileDigest{{m.Files[0].Path, m.Files[0].SHA256}, {twin.Path, twin.SHA256}})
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
	if report := bundle.Verify(nil); !report.OK() {
		t.Fatalf("%v", report.Problems)
	}
	if _, err := StoredPayloads(bundle); err == nil || !strings.Contains(err.Error(), "holds payloadId") {
		t.Fatalf("misnamed envelope: %v", err)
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
