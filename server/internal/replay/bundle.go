package replay

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"syscall"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// ManifestName is the manifest at the root of a bundle directory. It is also the path of the
// Merkle tree's metadata leaf, which no file can have (docs/specs/evidence-bundle.md).
const ManifestName = "manifest.json"

// The bundle's own JSON files (the manifest, the client and network records and everything under
// derived/) nest arrays and objects at most MaxJSONDepth levels deep and hold at most
// MaxJSONFileBytes each; a file past either limit is malformed (docs/specs/evidence-bundle.md,
// "Limits on bundle files", PR #49). Client blobs are opaque bytes whatever their media type:
// only their digest and size are checked.
const (
	MaxJSONDepth     = 64
	MaxJSONFileBytes = 64 << 20
)

// MaxBlobBytes is the most a client blob holds: the most an uploaded blob may hold (an inline
// one holds at most 4 MiB decoded); docs/specs/collect-payload.md, "Limits".
const MaxBlobBytes = 16 << 20

var bundlePath = regexp.MustCompile(`^(client|network|derived)/[A-Za-z0-9._/-]+$`)

// payloadID is a UUID in its canonical form, lowercase. It names the payload's envelope file, and
// no two paths of a bundle may differ only in letter case (docs/specs/evidence-bundle.md).
var payloadID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// sha256Hex is a lowercase hex SHA-256, the address of a blob.
var sha256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)

// ValidPayloadID reports whether id is a UUID in canonical form: 36 characters, lowercase
// hexadecimal digits. Ingest answers any other spelling (upper case, urn:uuid:) with 400.
func ValidPayloadID(id string) bool { return payloadID.MatchString(id) }

// envelopeProblem says why path, under client/payloads/, is not named <payloadId>.json.
func envelopeProblem(path string) string {
	name, ok := strings.CutPrefix(path, PayloadsDir)
	if !ok {
		return ""
	}
	if id, ok := strings.CutSuffix(name, ".json"); ok && ValidPayloadID(id) {
		return ""
	}
	return "an envelope is named <payloadId>.json, the payloadId being a lowercase UUID"
}

var roles = map[string]bool{
	"client-raw": true, "client-blob": true, "network-raw": true, "derived-cache": true,
}

// Bundle is an evidence bundle stored as a directory (docs/specs/evidence-bundle.md).
type Bundle struct {
	Root     string
	Manifest contract.BundleManifest
	files    map[string]contract.FileEntry
	// blobs is the path of each blob under client/blobs/ by its SHA-256, the first in byte-wise
	// order when the manifest lists several. A file that is not the content it is named after is
	// not among them.
	blobs map[string]string
	// missing are the missingBlobs by SHA-256, the first entry of each.
	missing map[string]contract.MissingBlob
	// fields is manifest.json as written, the input of the Merkle metadata leaf.
	fields map[string]any
}

// OpenBundle reads and checks the manifest of the bundle directory at root.
func OpenBundle(root string) (*Bundle, error) {
	// The manifest is a regular file, measured before it is read and read within the limit.
	data, err := readJSONFile(filepath.Join(root, ManifestName))
	if err != nil {
		return nil, fmt.Errorf("open bundle %s: manifest: %w", root, err)
	}
	manifest, fields, err := decodeManifest(data, "open bundle "+root)
	if err != nil {
		return nil, err
	}
	b := &Bundle{Root: root, Manifest: *manifest, files: make(map[string]contract.FileEntry), blobs: make(map[string]string), missing: make(map[string]contract.MissingBlob), fields: fields}
	for _, entry := range manifest.Files {
		b.files[entry.Path] = entry
		if digest, ok := blobDigest(entry.Path); ok && digest == entry.SHA256 {
			if first, listed := b.blobs[digest]; !listed || entry.Path < first {
				b.blobs[digest] = entry.Path
			}
		}
	}
	for _, blob := range manifest.MissingBlobs {
		if _, listed := b.missing[blob.SHA256]; !listed {
			b.missing[blob.SHA256] = blob
		}
	}
	return b, nil
}

// blobDigest returns the SHA-256 that a path under client/blobs/ is named after.
func blobDigest(path string) (string, bool) {
	name, ok := strings.CutPrefix(path, BlobsDir)
	digest, _, _ := strings.Cut(name, ".")
	return digest, ok
}

// CheckPath reports whether path is a valid bundle path: inside client/, network/ or derived/,
// without empty, "." or ".." segments.
func CheckPath(path string) error {
	if !bundlePath.MatchString(path) {
		return fmt.Errorf("invalid bundle path %q", path)
	}
	for _, part := range strings.Split(path, "/") {
		if part == "" || part == "." || part == ".." {
			return fmt.Errorf("invalid bundle path %q", path)
		}
	}
	return nil
}

// Has reports whether the manifest lists path.
func (b *Bundle) Has(path string) bool {
	_, ok := b.files[path]
	return ok
}

// Entry returns the manifest entry of path.
func (b *Bundle) Entry(path string) (contract.FileEntry, bool) {
	entry, ok := b.files[path]
	return entry, ok
}

// Paths returns every listed path in byte-wise order.
func (b *Bundle) Paths() []string {
	paths := make([]string, 0, len(b.files))
	for path := range b.files {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	return paths
}

// sizeLimit is the most bytes a listed file may hold to be read: what a client blob may hold,
// whether the path or the role says it is one (a manifest can pair them freely), and for any other
// file what the largest of them, a JSON file, may hold.
func sizeLimit(entry contract.FileEntry) (limit int64, kind string) {
	if entry.Role == "client-blob" || strings.HasPrefix(entry.Path, BlobsDir) {
		return MaxBlobBytes, "client blob"
	}
	return MaxJSONFileBytes, "file of a bundle"
}

// ReadFile reads a listed file: a regular file of the size its manifest entry gives, which is at
// most MaxBlobBytes for a client blob and MaxJSONFileBytes for any other file. No more than that
// size and one byte is read, so a file that reports size 0 and keeps returning data (procfs), or a
// large sparse file, cannot exhaust memory. Unlisted paths are refused: the manifest is the
// bundle.
func (b *Bundle) ReadFile(path string) ([]byte, error) {
	target, err := b.listed(path)
	if err != nil {
		return nil, err
	}
	entry := b.files[path]
	if limit, kind := sizeLimit(entry); entry.Bytes > limit {
		return nil, fmt.Errorf("%s: %d bytes, more than the %d a %s may hold", path, entry.Bytes, limit, kind)
	}
	f, size, err := openRegular(target)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if size != entry.Bytes {
		return nil, fmt.Errorf("%s: %d bytes, manifest %d", path, size, entry.Bytes)
	}
	data, err := io.ReadAll(io.LimitReader(f, size+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) != entry.Bytes {
		return nil, fmt.Errorf("%s: %d bytes read, manifest %d", path, len(data), entry.Bytes)
	}
	return data, nil
}

// readJSON reads a listed bundle JSON file: a regular file of at most MaxJSONFileBytes.
func (b *Bundle) readJSON(path string) ([]byte, error) {
	target, err := b.listed(path)
	if err != nil {
		return nil, err
	}
	return readJSONFile(target)
}

// listed returns where a listed path is on disk.
func (b *Bundle) listed(path string) (string, error) {
	if err := CheckPath(path); err != nil {
		return "", err
	}
	if !b.Has(path) {
		return "", fmt.Errorf("%s is not listed in the manifest", path)
	}
	return filepath.Join(b.Root, filepath.FromSlash(path)), nil
}

// Problem is one integrity finding.
type Problem struct {
	Kind   string `json:"kind"`
	Path   string `json:"path"`
	Detail string `json:"detail"`
}

func (p Problem) String() string { return p.Kind + ": " + p.Path + ": " + p.Detail }

// VerifyReport is the outcome of Verify.
type VerifyReport struct {
	Problems   []Problem `json:"problems"`
	MerkleRoot string    `json:"merkleRoot"`
	Files      int       `json:"files"`
	// Signature is absent (no signature, no key), missing (a key was given but the manifest is
	// unsigned), valid, invalid, unknown-key (signed by a key other than the one given) or
	// unchecked (signed, but no key was given).
	Signature string `json:"signature"`
	// KeyID is the id of the key the signature names, if the manifest is signed.
	KeyID string `json:"keyId,omitempty"`
}

// OK reports whether the bundle passed every check.
func (r VerifyReport) OK() bool { return len(r.Problems) == 0 }

// Verify checks every listed file's size and SHA-256, files that are present but unlisted, the
// Merkle root and, when publicKey is set, the Ed25519 signature over the root: with a key, an
// unsigned manifest fails (signature-missing), or stripping the signature from a tampered bundle
// would pass, and so does a signature whose keyId is not the key's id (signature-unknown-key): it
// was made by a key the verifier does not hold. Without a key the signature is optional, as the
// spec has it. It also checks what keeps a bundle storable as a directory on any file system:
// payload ids in their canonical lowercase form and no two paths that differ only in letter case.
// And every blob that a stored payload declares is a file or in missingBlobs, the file being the
// content it is named after: ingest sees to that, so a bundle that does not account for one was
// altered or written wrongly (nunchi-dev/nunchi#46). A record's blobRef that its payload does not
// declare is the client's own, and no problem of the bundle.
func (b *Bundle) Verify(publicKey ed25519.PublicKey) VerifyReport {
	report := VerifyReport{Files: len(b.Manifest.Files), Signature: "absent"}
	seen := make(map[string]bool)
	folded := make(map[string]string)
	digests := make([]FileDigest, 0, len(b.Manifest.Files))
	duplicate := false
	var envelopes []string // those that are as they are listed
	for _, segment := range b.Manifest.Segments {
		if !ValidPayloadID(segment.PayloadID) {
			report.add("bad-payload-id", ManifestName, fmt.Sprintf("segment payloadId %q is not a lowercase UUID", segment.PayloadID))
		}
	}
	for _, entry := range b.Manifest.Files {
		if seen[entry.Path] {
			report.add("duplicate-path", entry.Path, "listed more than once")
			duplicate = true
			continue
		}
		seen[entry.Path] = true
		lower := strings.ToLower(entry.Path)
		if other, ok := folded[lower]; ok {
			report.add("case-collision", entry.Path, "differs from "+other+" only in letter case")
		} else {
			folded[lower] = entry.Path
		}
		if err := CheckPath(entry.Path); err != nil {
			report.add("bad-path", entry.Path, err.Error())
			continue
		}
		problem := envelopeProblem(entry.Path)
		if problem != "" {
			report.add("bad-payload-id", entry.Path, problem)
		}
		if !roles[entry.Role] {
			report.add("bad-role", entry.Path, fmt.Sprintf("unknown role %q", entry.Role))
		}
		if digest, ok := blobDigest(entry.Path); ok && digest != entry.SHA256 {
			report.add("bad-blob-name", entry.Path, "a blob is named after its sha256, "+entry.SHA256)
		}
		digests = append(digests, FileDigest{Path: entry.Path, SHA256: entry.SHA256})
		size, actual, err := hashFile(filepath.Join(b.Root, filepath.FromSlash(entry.Path)), entry.Bytes)
		switch {
		case errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR):
			report.add("missing-file", entry.Path, "listed but not present")
			continue
		case errors.Is(err, errNotRegular):
			report.add("not-regular-file", entry.Path, "listed but not a regular file")
			continue
		case err != nil:
			report.add("unreadable-file", entry.Path, err.Error())
			continue
		}
		if size != entry.Bytes {
			report.add("size-mismatch", entry.Path, fmt.Sprintf("%d bytes, manifest %d", size, entry.Bytes))
		} else if actual != entry.SHA256 {
			report.add("digest-mismatch", entry.Path, fmt.Sprintf("sha256 %s, manifest %s", actual, entry.SHA256))
		} else if strings.HasPrefix(entry.Path, PayloadsDir) && problem == "" {
			envelopes = append(envelopes, entry.Path)
		}
	}
	b.checkBlobs(envelopes, &report)
	_ = filepath.WalkDir(b.Root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		relative, relErr := filepath.Rel(b.Root, path)
		if relErr != nil {
			return nil
		}
		relative = filepath.ToSlash(relative)
		if relative != ManifestName && !seen[relative] {
			report.add("unlisted-file", relative, "present but not in the manifest")
		}
		return nil
	})
	// With the metadata leaf even when no listed path is usable: the root the manifest states,
	// which its signature covers, must bind the metadata in every case.
	if !duplicate {
		meta, err := MetadataDigest(b.fields)
		root := ""
		if err == nil {
			root, err = MerkleRoot(append(digests, FileDigest{Path: ManifestName, SHA256: meta}))
		}
		if err != nil {
			report.add("merkle-error", ManifestName, err.Error())
		} else {
			report.MerkleRoot = root
			if root != b.Manifest.MerkleRoot {
				report.add("merkle-mismatch", ManifestName, fmt.Sprintf("computed %s, manifest %s", root, b.Manifest.MerkleRoot))
			}
		}
	}
	switch sig := b.Manifest.Signature; {
	case sig != nil:
		report.Signature, report.KeyID = "unchecked", sig.KeyID
		if publicKey == nil {
			break
		}
		if id := KeyID(publicKey); sig.KeyID != id {
			report.Signature = "unknown-key"
			report.add("signature-unknown-key", ManifestName, fmt.Sprintf("signed by key %q, not by the given key %s", sig.KeyID, id))
			break
		}
		report.Signature = "valid"
		if !verifySignature(publicKey, b.Manifest.MerkleRoot, sig) {
			report.Signature = "invalid"
			report.add("signature-invalid", ManifestName, "Ed25519 signature does not match the Merkle root")
		}
	case publicKey != nil:
		report.Signature = "missing"
		report.add("signature-missing", ManifestName, "a public key was given but the manifest carries no signature")
	}
	sort.SliceStable(report.Problems, func(i, j int) bool { return report.Problems[i].Path < report.Problems[j].Path })
	return report
}

func (r *VerifyReport) add(kind, path, detail string) {
	r.Problems = append(r.Problems, Problem{Kind: kind, Path: path, Detail: detail})
}

// KeyID is the id a signature gives its key (docs/specs/evidence-bundle.md, "Merkle root"): the
// first 16 lowercase hex characters of the SHA-256 of the raw 32-byte Ed25519 public key, as the
// capture server's seal.go derives it.
func KeyID(key ed25519.PublicKey) string {
	sum := sha256.Sum256(key)
	return hex.EncodeToString(sum[:8])
}

func verifySignature(key ed25519.PublicKey, root string, sig *contract.Signature) bool {
	if sig.Alg != "ed25519" {
		return false
	}
	message, err := hex.DecodeString(root)
	if err != nil {
		return false
	}
	value, err := base64.StdEncoding.DecodeString(sig.Value)
	if err != nil {
		return false
	}
	return ed25519.Verify(key, message, value)
}

// MetadataDigest is the digest of the Merkle tree's metadata leaf: the SHA-256 of the canonical
// JSON of the manifest's fields without merkleRoot and signature, so the root, and a signature
// over it, cover every field the manifest states (docs/specs/evidence-bundle.md).
func MetadataDigest(fields map[string]any) (string, error) {
	if fields == nil {
		return "", errors.New("no manifest fields")
	}
	rest := make(map[string]any, len(fields))
	for name, value := range fields {
		if name != "merkleRoot" && name != "signature" {
			rest[name] = value
		}
	}
	data, err := canonjson.Marshal(rest)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}

// ManifestRoot is the Merkle root of a manifest: one leaf per file and the metadata leaf. The
// fields are those of m as encoding/json writes them, which is how manifests are written.
func ManifestRoot(m *contract.BundleManifest) (string, error) {
	data, err := json.Marshal(m)
	if err != nil {
		return "", err
	}
	var fields map[string]any
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if err := decoder.Decode(&fields); err != nil {
		return "", err
	}
	meta, err := MetadataDigest(fields)
	if err != nil {
		return "", err
	}
	leaves := make([]FileDigest, 0, len(m.Files)+1)
	for _, f := range m.Files {
		leaves = append(leaves, FileDigest{Path: f.Path, SHA256: f.SHA256})
	}
	return MerkleRoot(append(leaves, FileDigest{Path: ManifestName, SHA256: meta}))
}

// checkBlobs reports the blobs that the envelopes declare and the manifest does not account for.
func (b *Bundle) checkBlobs(envelopes []string, report *VerifyReport) {
	for _, path := range envelopes {
		declared, err := b.declaredBlobs(path)
		if err != nil {
			report.add("bad-payload", path, err.Error())
			continue
		}
		for _, digest := range declared {
			_, held := blobFile(b, digest)
			if _, missing := b.missing[digest]; !held && !missing {
				report.add("missing-blob", path, "declares blob "+digest+", neither a file nor in missingBlobs")
			}
		}
	}
}

// declaredBlobs returns the SHA-256 of every blob that the payload envelope at path declares, each
// once. An envelope that is not the payload it is named after, or has no canonical form, is an
// error.
func (b *Bundle) declaredBlobs(path string) ([]string, error) {
	data, err := b.readJSON(path)
	if err != nil {
		return nil, err
	}
	var payload map[string]any
	if err := decodeJSON(data, &payload, (*json.Decoder).UseNumber); err != nil {
		return nil, err
	}
	if _, err := canonjson.Marshal(payload); err != nil {
		return nil, err
	}
	blobs, isList := []any(nil), true
	if value, ok := payload["blobs"]; ok {
		blobs, isList = value.([]any)
	}
	if payload == nil || !isList {
		return nil, errors.New("not a payload envelope")
	}
	if id, ok := payload["payloadId"].(string); !ok || path != PayloadsDir+id+".json" {
		return nil, fmt.Errorf("the envelope holds payloadId %v", payload["payloadId"])
	}
	var digests []string
	seen := make(map[string]bool, len(blobs))
	for _, item := range blobs {
		blob, _ := item.(map[string]any)
		digest, ok := blob["sha256"].(string)
		if !ok {
			return nil, errors.New("declares a blob without a sha256")
		}
		if !seen[digest] {
			seen[digest] = true
			digests = append(digests, digest)
		}
	}
	return digests, nil
}

// decodeJSON decodes data, which must hold exactly one JSON value, into v; configure, if set,
// prepares the decoder. Before decoding it refuses a text of more than MaxJSONFileBytes and what
// canonical JSON refuses (docs/specs/evidence-bundle.md, "Canonical JSON"): nesting deeper than
// MaxJSONDepth, invalid UTF-8, unpaired surrogate escapes and an object that names a member
// twice. After the value only whitespace may follow. encoding/json
// alone turns invalid UTF-8 and a lone surrogate into U+FFFD and stops reading at the end of the
// first value, so different manifest texts would decode to the same fields, and so to the same
// metadata leaf, Merkle root and signature, where the Python verifier refuses them.
func decodeJSON(data []byte, v any, configure func(*json.Decoder)) error {
	if err := checkJSONSize(int64(len(data))); err != nil {
		return err
	}
	if err := checkJSONDepth(data); err != nil {
		return err
	}
	if err := canonjson.Check(data); err != nil {
		return err
	}
	if err := checkJSONMembers(data); err != nil {
		return err
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	if configure != nil {
		configure(decoder)
	}
	if err := decoder.Decode(v); err != nil {
		return err
	}
	if len(bytes.TrimLeft(data[decoder.InputOffset():], " \t\r\n")) > 0 {
		return errors.New("trailing data after the JSON value")
	}
	return nil
}

// checkJSONSize refuses a bundle JSON file of more than MaxJSONFileBytes.
func checkJSONSize(size int64) error {
	if size > MaxJSONFileBytes {
		return fmt.Errorf("%d bytes, more than the %d bytes a bundle JSON file may hold", size, MaxJSONFileBytes)
	}
	return nil
}

// checkJSONMembers refuses an object that names a member twice. Bundle JSON is I-JSON
// (docs/specs/evidence-bundle.md, "Canonical JSON"), which forbids repeated names, and decoders
// resolve a repeat differently: encoding/json keeps the last copy in a map but merges the copies
// into a struct, so the Merkle metadata leaf and the tools would read different manifests.
// Names are compared decoded, so "a" and "\u0061" are one name. checkJSONDepth has already
// bounded the nesting.
func checkJSONMembers(data []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	return checkMembers(decoder)
}

func checkMembers(decoder *json.Decoder) error {
	token, err := decoder.Token()
	if err != nil {
		return err
	}
	switch token {
	case json.Delim('{'):
		names := make(map[string]bool)
		for decoder.More() {
			if token, err = decoder.Token(); err != nil {
				return err
			}
			name, _ := token.(string)
			if names[name] {
				return fmt.Errorf("member %q appears more than once in an object", name)
			}
			names[name] = true
			if err := checkMembers(decoder); err != nil {
				return err
			}
		}
	case json.Delim('['):
		for decoder.More() {
			if err := checkMembers(decoder); err != nil {
				return err
			}
		}
	default:
		return nil
	}
	_, err = decoder.Token() // the closing delimiter
	return err
}

// checkJSONDepth refuses JSON text that nests arrays and objects deeper than MaxJSONDepth. It
// scans without decoding, so a hostile file cannot make the decoder recurse.
func checkJSONDepth(data []byte) error {
	depth := 0
	inString, escaped := false, false
	for _, c := range data {
		switch {
		case inString:
			switch {
			case escaped:
				escaped = false
			case c == '\\':
				escaped = true
			case c == '"':
				inString = false
			}
		case c == '"':
			inString = true
		case c == '[' || c == '{':
			depth++
			if depth > MaxJSONDepth {
				return fmt.Errorf("JSON nested deeper than %d levels", MaxJSONDepth)
			}
		case c == ']' || c == '}':
			depth--
		}
	}
	return nil
}

// FileDigest is one Merkle leaf input: a bundle path and the hex SHA-256 of its content.
type FileDigest struct {
	Path   string
	SHA256 string
}

// MerkleRoot computes a Merkle tree root (docs/specs/evidence-bundle.md): leaves
// SHA-256(0x00 || path || 0x00 || digest) in byte-wise path order, parents
// SHA-256(0x01 || left || right), an odd last node promoted unchanged. A bundle's root also has
// the metadata leaf: see ManifestRoot.
func MerkleRoot(files []FileDigest) (string, error) {
	if len(files) == 0 {
		return "", errors.New("merkle root of an empty file list")
	}
	ordered := slices.Clone(files)
	sort.Slice(ordered, func(i, j int) bool { return ordered[i].Path < ordered[j].Path })
	level := make([][]byte, 0, len(ordered))
	for i, file := range ordered {
		if i > 0 && ordered[i-1].Path == file.Path {
			return "", fmt.Errorf("duplicate path %s", file.Path)
		}
		digest, err := hex.DecodeString(file.SHA256)
		if err != nil || len(digest) != sha256.Size {
			return "", fmt.Errorf("%s: invalid sha256 %q", file.Path, file.SHA256)
		}
		h := sha256.New()
		h.Write([]byte{0x00})
		h.Write([]byte(file.Path))
		h.Write([]byte{0x00})
		h.Write(digest)
		level = append(level, h.Sum(nil))
	}
	for len(level) > 1 {
		next := make([][]byte, 0, (len(level)+1)/2)
		for i := 0; i+1 < len(level); i += 2 {
			h := sha256.New()
			h.Write([]byte{0x01})
			h.Write(level[i])
			h.Write(level[i+1])
			next = append(next, h.Sum(nil))
		}
		if len(level)%2 == 1 {
			next = append(next, level[len(level)-1])
		}
		level = next
	}
	return hex.EncodeToString(level[0]), nil
}

// missingBlob returns the missingBlobs entry of a blob the bundle declares and lacks.
func (b *Bundle) missingBlob(digest string) (contract.MissingBlob, bool) {
	blob, ok := b.missing[digest]
	return blob, ok
}
