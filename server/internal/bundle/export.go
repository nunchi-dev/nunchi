package bundle

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// Getter returns file contents by SHA-256 (store.Blobs satisfies it).
type Getter interface {
	Get(ctx context.Context, digest string) ([]byte, error)
}

// EncodeManifest returns manifest.json: the canonical JSON of the manifest followed by a line
// feed (docs/specs/evidence-bundle.md, "Canonical JSON"), so equal manifests encode to equal bytes
// in every language.
func EncodeManifest(m *contract.BundleManifest) ([]byte, error) {
	return canonjson.Line(m)
}

// entries returns manifest.json followed by the files, sorted by path, with verified contents.
func entries(ctx context.Context, m *contract.BundleManifest, blobs Getter) ([]string, [][]byte, error) {
	manifest, err := EncodeManifest(m)
	if err != nil {
		return nil, nil, err
	}
	paths, contents := []string{"manifest.json"}, [][]byte{manifest}
	files := append([]contract.FileEntry(nil), m.Files...)
	SortFiles(files)
	for _, f := range files {
		if !ValidPath(f.Path) {
			return nil, nil, fmt.Errorf("bundle: invalid path %q", f.Path)
		}
		content, err := blobs.Get(ctx, f.SHA256)
		if err != nil {
			return nil, nil, fmt.Errorf("bundle: %s: %w", f.Path, err)
		}
		if !equalDigest(content, f.SHA256) || int64(len(content)) != f.Bytes {
			return nil, nil, fmt.Errorf("bundle: %s does not match the manifest", f.Path)
		}
		paths = append(paths, f.Path)
		contents = append(contents, content)
	}
	return paths, contents, nil
}

// ExportDir writes a self-contained bundle directory: manifest.json and every file, copied out of
// the content store. dir must not exist yet.
func ExportDir(ctx context.Context, m *contract.BundleManifest, blobs Getter, dir string) error {
	paths, contents, err := entries(ctx, m, blobs)
	if err != nil {
		return err
	}
	if _, err := os.Stat(dir); err == nil {
		return fmt.Errorf("bundle: %s already exists", dir)
	}
	for i, p := range paths {
		target := filepath.Join(dir, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(target, contents[i], 0o600); err != nil {
			return err
		}
	}
	return nil
}

// WriteTar writes the bundle as a deterministic tar archive: entries sorted by path (manifest
// first), mtime 0, uid and gid 0, mode 0644. Compress it with zstd to obtain the .tar.zst form of
// the specification.
func WriteTar(ctx context.Context, w io.Writer, m *contract.BundleManifest, blobs Getter) error {
	paths, contents, err := entries(ctx, m, blobs)
	if err != nil {
		return err
	}
	tw := tar.NewWriter(w)
	for i, p := range paths {
		hdr := &tar.Header{
			Typeflag: tar.TypeReg, Name: p, Size: int64(len(contents[i])), Mode: 0o644,
			ModTime: time.Unix(0, 0), Format: tar.FormatPAX,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		if _, err := tw.Write(contents[i]); err != nil {
			return err
		}
	}
	return tw.Close()
}

// ReadDir loads a bundle directory written by ExportDir, verifying every file against the
// manifest, the Merkle root and, when pub is not nil, the signature. It returns the manifest.
func ReadDir(dir string, pub ed25519.PublicKey) (*contract.BundleManifest, error) {
	data, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		return nil, err
	}
	m, err := decodeManifest(data)
	if err != nil {
		return nil, fmt.Errorf("%w: manifest.json: %w", ErrInvalid, err)
	}
	for _, f := range m.Files {
		if !ValidPath(f.Path) {
			return nil, fmt.Errorf("bundle: invalid path %q", f.Path)
		}
		content, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(f.Path)))
		if err != nil {
			return nil, err
		}
		if !equalDigest(content, f.SHA256) || int64(len(content)) != f.Bytes {
			return nil, fmt.Errorf("%w: %s was modified", ErrInvalid, f.Path)
		}
	}
	if err := VerifyManifest(m, pub); err != nil {
		return nil, err
	}
	return m, nil
}

// decodeManifest reads manifest.json so that its text says nothing but what the Merkle root and
// the signature cover, which is the decoded manifest. A text that another reader could understand
// in another way is refused: one that repeats a member name, holds more than one value, or spells
// a name in other letters, which encoding/json takes for the field.
func decodeManifest(data []byte) (*contract.BundleManifest, error) {
	canonical, err := canonjson.Canonicalize(data) // one I-JSON value, no deeper than a bundle's JSON
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	if err := checkMembers(dec); err != nil {
		return nil, err
	}
	var m contract.BundleManifest
	dec = json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&m); err != nil {
		return nil, err
	}
	decoded, err := canonjson.Marshal(&m)
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(canonical, decoded) {
		return nil, errors.New("its members are not those of a manifest")
	}
	return &m, nil
}

// checkMembers refuses a JSON value in which an object repeats a member name.
func checkMembers(dec *json.Decoder) error {
	token, err := dec.Token()
	if err != nil {
		return err
	}
	names := map[string]bool{}
	switch token {
	case json.Delim('{'):
		for dec.More() {
			token, err := dec.Token()
			if err != nil {
				return err
			}
			name, _ := token.(string)
			if names[name] {
				return fmt.Errorf("the member %q appears more than once in an object", name)
			}
			names[name] = true
			if err := checkMembers(dec); err != nil {
				return err
			}
		}
	case json.Delim('['):
		for dec.More() {
			if err := checkMembers(dec); err != nil {
				return err
			}
		}
	default:
		return nil
	}
	_, err = dec.Token() // the closing delimiter
	return err
}
