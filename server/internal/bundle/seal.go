package bundle

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// Roles of bundle files (manifest files[].role).
const (
	RoleClientRaw    = "client-raw"
	RoleClientBlob   = "client-blob"
	RoleNetworkRaw   = "network-raw"
	RoleDerivedCache = "derived-cache"
)

var (
	pathRE   = regexp.MustCompile(`^(client|network|derived)/[A-Za-z0-9._/-]+$`)
	digestRE = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

// ValidPath reports whether p is an allowed bundle file path (schema pattern, no "." or ".."
// segments, no empty segments).
func ValidPath(p string) bool {
	if !pathRE.MatchString(p) {
		return false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

// SortFiles orders files by path, byte-wise, as the Merkle root requires.
func SortFiles(files []contract.FileEntry) {
	slices.SortFunc(files, func(a, b contract.FileEntry) int { return strings.Compare(a.Path, b.Path) })
}

// MetadataPath is the path of the Merkle leaf that holds the manifest's own fields. No bundle
// file can have it: file paths start with client/, network/ or derived/.
const MetadataPath = "manifest.json"

// MetadataDigest is the SHA-256 of the canonical JSON of the manifest without merkleRoot and
// signature: everything the manifest states besides its root, from the session identity, times,
// origin, consent and retention to each file's role and media type.
func MetadataDigest(m *contract.BundleManifest) ([32]byte, error) {
	data, err := json.Marshal(m)
	if err != nil {
		return [32]byte{}, err
	}
	var fields map[string]any
	if err := json.Unmarshal(data, &fields); err != nil {
		return [32]byte{}, err
	}
	delete(fields, "merkleRoot")
	delete(fields, "signature")
	canonical, err := canonjson.Marshal(fields)
	if err != nil {
		return [32]byte{}, err
	}
	return sha256.Sum256(canonical), nil
}

// ManifestRoot computes a manifest's Merkle root (docs/specs/evidence-bundle.md, "Merkle root"):
// one leaf per file plus the metadata leaf (MetadataPath, MetadataDigest), so the root, and a
// signature over it, authenticate the whole manifest and not only the file contents.
func ManifestRoot(m *contract.BundleManifest) ([32]byte, error) {
	meta, err := MetadataDigest(m)
	if err != nil {
		return [32]byte{}, err
	}
	leaves := append(slices.Clone(m.Files), contract.FileEntry{Path: MetadataPath, SHA256: hex.EncodeToString(meta[:])})
	return MerkleRoot(leaves)
}

// MerkleRoot computes the Merkle tree over leaves: sorted by path, leaf hashes
// SHA-256(0x00 || path || 0x00 || digest), parents SHA-256(0x01 || left || right), an odd last
// node promoted unchanged. ManifestRoot calls it with the files and the metadata leaf.
func MerkleRoot(files []contract.FileEntry) ([32]byte, error) {
	if len(files) == 0 {
		return [32]byte{}, errors.New("bundle: no files")
	}
	sorted := slices.Clone(files)
	SortFiles(sorted)
	level := make([][32]byte, len(sorted))
	for i, f := range sorted {
		if i > 0 && sorted[i-1].Path == f.Path {
			return [32]byte{}, fmt.Errorf("bundle: duplicate path %s", f.Path)
		}
		digest, err := hex.DecodeString(f.SHA256)
		if err != nil || len(digest) != 32 || !digestRE.MatchString(f.SHA256) {
			return [32]byte{}, fmt.Errorf("bundle: bad digest for %s", f.Path)
		}
		leaf := make([]byte, 0, 2+len(f.Path)+32)
		leaf = append(leaf, 0x00)
		leaf = append(leaf, f.Path...)
		leaf = append(leaf, 0x00)
		leaf = append(leaf, digest...)
		level[i] = sha256.Sum256(leaf)
	}
	for len(level) > 1 {
		next := make([][32]byte, 0, (len(level)+1)/2)
		for i := 0; i < len(level); i += 2 {
			if i+1 == len(level) {
				next = append(next, level[i])
				continue
			}
			node := make([]byte, 0, 65)
			node = append(node, 0x01)
			node = append(node, level[i][:]...)
			node = append(node, level[i+1][:]...)
			next = append(next, sha256.Sum256(node))
		}
		level = next
	}
	return level[0], nil
}

// Signer signs Merkle roots with Ed25519.
type Signer struct {
	KeyID string
	key   ed25519.PrivateKey
}

// KeyID derives the key id of a public key: the first 16 hex characters of its SHA-256.
func KeyID(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return hex.EncodeToString(sum[:8])
}

// NewSigner wraps a private key.
func NewSigner(key ed25519.PrivateKey) *Signer {
	return &Signer{KeyID: KeyID(key.Public().(ed25519.PublicKey)), key: key}
}

// Public returns the verification key.
func (s *Signer) Public() ed25519.PublicKey { return s.key.Public().(ed25519.PublicKey) }

// GenerateKey creates a key pair and returns the private key as PKCS#8 PEM.
func GenerateKey() ([]byte, error) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return nil, err
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), nil
}

// LoadSigner reads a PKCS#8 PEM Ed25519 private key.
func LoadSigner(path string) (*Signer, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, fmt.Errorf("bundle: %s is not a PKCS#8 PEM private key", path)
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	priv, ok := key.(ed25519.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("bundle: %s is not an Ed25519 key", path)
	}
	return NewSigner(priv), nil
}

// PublicKeyPEM encodes a public key as PKIX PEM.
func PublicKeyPEM(pub ed25519.PublicKey) ([]byte, error) {
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return nil, err
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}), nil
}

// ParsePublicKeyPEM decodes a PKIX PEM Ed25519 public key.
func ParsePublicKeyPEM(data []byte) (ed25519.PublicKey, error) {
	block, _ := pem.Decode(data)
	if block == nil {
		return nil, errors.New("bundle: no PEM block")
	}
	key, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	pub, ok := key.(ed25519.PublicKey)
	if !ok {
		return nil, errors.New("bundle: not an Ed25519 public key")
	}
	return pub, nil
}

// Seal sorts the manifest's files, sets its Merkle root (ManifestRoot) and, when signer is not
// nil, signs the root bytes.
func Seal(m *contract.BundleManifest, signer *Signer) error {
	for _, f := range m.Files {
		if !ValidPath(f.Path) {
			return fmt.Errorf("bundle: invalid path %q", f.Path)
		}
	}
	SortFiles(m.Files)
	root, err := ManifestRoot(m)
	if err != nil {
		return err
	}
	m.MerkleRoot = hex.EncodeToString(root[:])
	m.Signature = nil
	if signer != nil {
		sig := ed25519.Sign(signer.key, root[:])
		m.Signature = &contract.Signature{Alg: "ed25519", KeyID: signer.KeyID, Value: base64.StdEncoding.EncodeToString(sig)}
	}
	return nil
}

// ErrInvalid reports a manifest whose root or signature does not verify.
var ErrInvalid = errors.New("bundle: verification failed")

// VerifyManifest recomputes the Merkle root of m, which covers every manifest field, and, when pub
// is not nil, checks the signature. It does not read file contents; see ReadDir.
func VerifyManifest(m *contract.BundleManifest, pub ed25519.PublicKey) error {
	root, err := ManifestRoot(m)
	if err != nil {
		return err
	}
	if hex.EncodeToString(root[:]) != m.MerkleRoot {
		return fmt.Errorf("%w: merkle root %s, manifest says %s", ErrInvalid, hex.EncodeToString(root[:]), m.MerkleRoot)
	}
	if pub == nil {
		return nil
	}
	if m.Signature == nil || m.Signature.Alg != "ed25519" {
		return fmt.Errorf("%w: no ed25519 signature", ErrInvalid)
	}
	if m.Signature.KeyID != KeyID(pub) {
		return fmt.Errorf("%w: signed by key %s, verifying with %s", ErrInvalid, m.Signature.KeyID, KeyID(pub))
	}
	sig, err := base64.StdEncoding.DecodeString(m.Signature.Value)
	if err != nil || !ed25519.Verify(pub, root[:], sig) {
		return fmt.Errorf("%w: bad signature", ErrInvalid)
	}
	return nil
}

// equalDigest compares content with a hex digest.
func equalDigest(content []byte, digest string) bool {
	sum := sha256.Sum256(content)
	want, err := hex.DecodeString(digest)
	return err == nil && bytes.Equal(sum[:], want)
}
