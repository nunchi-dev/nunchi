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

// Size returns how many bytes a bundle's files and its manifest.json have together, as its manifest
// says: a tar archive of it (WriteTar) adds a header and some padding to each.
func Size(m *contract.BundleManifest) (int64, error) {
	manifest, err := EncodeManifest(m)
	if err != nil {
		return 0, err
	}
	size := int64(len(manifest))
	for _, f := range m.Files {
		size += f.Bytes
	}
	return size, nil
}

// Sizer reports whether a content is stored, and its size, without reading it (store.Blobs
// satisfies it).
type Sizer interface {
	Size(ctx context.Context, digest string) (size int64, ok bool, err error)
}

// Check reports an error when a file of the bundle is not stored, or not with the size that the
// manifest gives, or may not be exported by its name. It reads no content.
func Check(ctx context.Context, m *contract.BundleManifest, blobs Sizer) error {
	for _, f := range m.Files {
		if !ValidPath(f.Path) {
			return fmt.Errorf("bundle: invalid path %q", f.Path)
		}
		size, ok, err := blobs.Size(ctx, f.SHA256)
		switch {
		case err != nil:
			return fmt.Errorf("bundle: %s: %w", f.Path, err)
		case !ok:
			return fmt.Errorf("bundle: %s is not stored", f.Path)
		case size != f.Bytes:
			return fmt.Errorf("bundle: %s does not match the manifest", f.Path)
		}
	}
	return nil
}

// each calls fn with manifest.json and then with every file, sorted by path. Each content is read
// and verified just before its call, so there is never more than one in memory.
func each(ctx context.Context, m *contract.BundleManifest, blobs Getter, fn func(path string, content []byte) error) error {
	manifest, err := EncodeManifest(m)
	if err != nil {
		return err
	}
	if err := fn("manifest.json", manifest); err != nil {
		return err
	}
	files := append([]contract.FileEntry(nil), m.Files...)
	SortFiles(files)
	for _, f := range files {
		if !ValidPath(f.Path) {
			return fmt.Errorf("bundle: invalid path %q", f.Path)
		}
		if err := ctx.Err(); err != nil { // whoever wanted the bundle is gone
			return err
		}
		content, err := blobs.Get(ctx, f.SHA256)
		if err != nil {
			return fmt.Errorf("bundle: %s: %w", f.Path, err)
		}
		if !equalDigest(content, f.SHA256) || int64(len(content)) != f.Bytes {
			return fmt.Errorf("bundle: %s does not match the manifest", f.Path)
		}
		if err := fn(f.Path, content); err != nil {
			return err
		}
	}
	return nil
}

// verify reads every file of the bundle and checks it, before the first byte of it is written.
func verify(ctx context.Context, m *contract.BundleManifest, blobs Getter) error {
	return each(ctx, m, blobs, func(string, []byte) error { return nil })
}

// ExportDir writes a self-contained bundle directory: manifest.json and every file, copied out of
// the content store. dir must not exist yet.
func ExportDir(ctx context.Context, m *contract.BundleManifest, blobs Getter, dir string) error {
	if err := verify(ctx, m, blobs); err != nil {
		return err
	}
	if _, err := os.Stat(dir); err == nil {
		return fmt.Errorf("bundle: %s already exists", dir)
	}
	return each(ctx, m, blobs, func(path string, content []byte) error {
		target := filepath.Join(dir, filepath.FromSlash(path))
		if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
			return err
		}
		return os.WriteFile(target, content, 0o600)
	})
}

// WriteTar writes the bundle as a deterministic tar archive: entries sorted by path (manifest
// first), mtime 0, uid and gid 0, mode 0644. Compress it with zstd to obtain the .tar.zst form of
// the specification. It reads every file twice: nothing is written of a bundle with a damaged or
// missing one.
func WriteTar(ctx context.Context, w io.Writer, m *contract.BundleManifest, blobs Getter) error {
	if err := verify(ctx, m, blobs); err != nil {
		return err
	}
	return StreamTar(ctx, w, m, blobs)
}

// StreamTar is WriteTar without the first look at every file: each is read once, and verified
// before it is written. After an error, what was written is the beginning of an archive, which
// must not pass for a whole one.
func StreamTar(ctx context.Context, w io.Writer, m *contract.BundleManifest, blobs Getter) error {
	tw := tar.NewWriter(w)
	err := each(ctx, m, blobs, func(path string, content []byte) error {
		hdr := &tar.Header{
			Typeflag: tar.TypeReg, Name: path, Size: int64(len(content)), Mode: 0o644,
			ModTime: time.Unix(0, 0), Format: tar.FormatPAX,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		_, err := tw.Write(content)
		return err
	})
	if err != nil {
		return err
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
