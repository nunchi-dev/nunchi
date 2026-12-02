package replay

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"os"
	"path/filepath"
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
