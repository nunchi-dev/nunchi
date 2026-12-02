package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sync"
	"time"
)

var (
	// ErrBlobNotFound reports a digest the store does not hold.
	ErrBlobNotFound = errors.New("store: blob not found")
	// ErrDigestMismatch reports content whose SHA-256 differs from the announced digest.
	ErrDigestMismatch = errors.New("store: content does not match its SHA-256")
	// ErrBlobTooLarge reports content above the caller's size limit.
	ErrBlobTooLarge = errors.New("store: blob exceeds the size limit")
	// ErrBadDigest reports a digest that is not 64 lowercase hex characters.
	ErrBadDigest = errors.New("store: digest is not lowercase hex SHA-256")
)

var digestRE = regexp.MustCompile(`^[a-f0-9]{64}$`)

// ValidDigest reports whether s is a lowercase hex SHA-256 digest.
func ValidDigest(s string) bool { return digestRE.MatchString(s) }

// Digest returns the lowercase hex SHA-256 of content.
func Digest(content []byte) string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

// Blobs is a content-addressed store: every content is kept once, under its SHA-256, across
// sessions and bundles (dedup layer 4). The address is the integrity proof.
type Blobs interface {
	// Put stores content and returns its digest. Storing existing content is a no-op.
	Put(ctx context.Context, content []byte) (string, error)
	// PutStream stores at most max bytes read from r, but only when their SHA-256 equals want.
	PutStream(ctx context.Context, want string, r io.Reader, max int64) (int64, error)
	Get(ctx context.Context, digest string) ([]byte, error)
	Has(ctx context.Context, digest string) (bool, error)
	// Size returns the length of an intact blob; ok is false when it is missing or damaged.
	Size(ctx context.Context, digest string) (size int64, ok bool, err error)
	// Walk calls fn for every blob with the time it was last stored: storing existing content
	// again refreshes it, so a blob that a new bundle references is never older than that bundle.
	Walk(ctx context.Context, fn func(digest string, storedAt time.Time) error) error
	// Delete removes a blob; a missing one is not an error.
	Delete(ctx context.Context, digest string) error
}

// readLimited reads r up to max bytes and verifies the digest.
func readLimited(want string, r io.Reader, max int64) ([]byte, error) {
	if !ValidDigest(want) {
		return nil, ErrBadDigest
	}
	content, err := io.ReadAll(io.LimitReader(r, max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(content)) > max {
		return nil, ErrBlobTooLarge
	}
	if Digest(content) != want {
		return nil, ErrDigestMismatch
	}
	return content, nil
}

// MemoryBlobs is an in-process Blobs. Now, when set, is its clock.
type MemoryBlobs struct {
	Now func() time.Time
	mu  sync.RWMutex
	m   map[string][]byte
	at  map[string]time.Time
}

var _ Blobs = (*MemoryBlobs)(nil)

// NewMemoryBlobs returns an empty in-process blob store.
func NewMemoryBlobs() *MemoryBlobs {
	return &MemoryBlobs{m: make(map[string][]byte), at: make(map[string]time.Time)}
}

func (s *MemoryBlobs) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// Put implements Blobs.
func (s *MemoryBlobs) Put(_ context.Context, content []byte) (string, error) {
	d := Digest(content)
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.m[d]; !ok {
		s.m[d] = slices.Clone(content)
	}
	s.at[d] = s.now()
	return d, nil
}

// Walk implements Blobs.
func (s *MemoryBlobs) Walk(_ context.Context, fn func(string, time.Time) error) error {
	s.mu.RLock()
	at := maps.Clone(s.at)
	s.mu.RUnlock()
	for d, t := range at {
		if err := fn(d, t); err != nil {
			return err
		}
	}
	return nil
}

// Delete implements Blobs.
func (s *MemoryBlobs) Delete(_ context.Context, digest string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.m, digest)
	delete(s.at, digest)
	return nil
}

// PutStream implements Blobs.
func (s *MemoryBlobs) PutStream(ctx context.Context, want string, r io.Reader, max int64) (int64, error) {
	content, err := readLimited(want, r, max)
	if err != nil {
		return 0, err
	}
	_, err = s.Put(ctx, content)
	return int64(len(content)), err
}

// Get implements Blobs.
func (s *MemoryBlobs) Get(_ context.Context, digest string) ([]byte, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v, ok := s.m[digest]
	if !ok {
		return nil, ErrBlobNotFound
	}
	return slices.Clone(v), nil
}

// Has implements Blobs.
func (s *MemoryBlobs) Has(_ context.Context, digest string) (bool, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	_, ok := s.m[digest]
	return ok, nil
}

// Size implements Blobs.
func (s *MemoryBlobs) Size(_ context.Context, digest string) (int64, bool, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v, ok := s.m[digest]
	return int64(len(v)), ok, nil
}

// FSBlobs stores blobs as files named by digest under a directory (<dir>/<d[:2]>/<d>). Writes go
// to a temporary file first and are renamed into place, so readers never see partial content.
type FSBlobs struct {
	dir string
}

var _ Blobs = (*FSBlobs)(nil)

// NewFSBlobs returns a blob store rooted at dir, creating it when needed.
func NewFSBlobs(dir string) (*FSBlobs, error) {
	if err := os.MkdirAll(filepath.Join(dir, "tmp"), 0o700); err != nil {
		return nil, err
	}
	return &FSBlobs{dir: dir}, nil
}

func (s *FSBlobs) path(digest string) string {
	return filepath.Join(s.dir, digest[:2], digest)
}

// Put implements Blobs.
func (s *FSBlobs) Put(_ context.Context, content []byte) (string, error) {
	d := Digest(content)
	return d, s.write(d, content)
}

func (s *FSBlobs) write(digest string, content []byte) error {
	final := s.path(digest)
	if intact(final, content) {
		now := time.Now()
		_ = os.Chtimes(final, now, now) // stored again: young enough to survive collection
		return nil
	}
	// Missing, or damaged (a crash before the data reached the disk, or any other corruption):
	// write it (again) through a synced temporary file, so a repeated store repairs it.
	if err := os.MkdirAll(filepath.Dir(final), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Join(s.dir, "tmp"), digest[:8]+"-*")
	if err != nil {
		return err
	}
	_, werr := tmp.Write(content)
	serr := tmp.Sync() // the data is durable before the name points at it
	cerr := tmp.Close()
	if werr != nil || serr != nil || cerr != nil {
		os.Remove(tmp.Name())
		return errors.Join(werr, serr, cerr)
	}
	if err := os.Rename(tmp.Name(), final); err != nil {
		os.Remove(tmp.Name())
		if intact(final, content) {
			return nil // a concurrent writer stored the same content
		}
		return err
	}
	return syncDir(filepath.Dir(final))
}

// intact reports whether the file at path holds exactly content.
func intact(path string, content []byte) bool {
	info, err := os.Stat(path)
	if err != nil || info.Size() != int64(len(content)) {
		return false
	}
	have, err := os.ReadFile(path)
	return err == nil && bytes.Equal(have, content)
}

// syncDir makes a rename in dir durable. Windows cannot sync a directory handle; NTFS journals
// the rename itself.
func syncDir(dir string) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	return errors.Join(d.Sync(), d.Close())
}

// PutStream implements Blobs.
func (s *FSBlobs) PutStream(_ context.Context, want string, r io.Reader, max int64) (int64, error) {
	content, err := readLimited(want, r, max)
	if err != nil {
		return 0, err
	}
	return int64(len(content)), s.write(want, content)
}

// Walk implements Blobs: the modification time of each file is the time it was last stored.
func (s *FSBlobs) Walk(_ context.Context, fn func(string, time.Time) error) error {
	return filepath.WalkDir(s.dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == "tmp" {
				return fs.SkipDir
			}
			return nil
		}
		if !ValidDigest(d.Name()) {
			return nil
		}
		info, err := d.Info()
		if errors.Is(err, fs.ErrNotExist) {
			return nil // deleted meanwhile
		}
		if err != nil {
			return err
		}
		return fn(d.Name(), info.ModTime())
	})
}

// Delete implements Blobs.
func (s *FSBlobs) Delete(_ context.Context, digest string) error {
	if !ValidDigest(digest) {
		return ErrBadDigest
	}
	if err := os.Remove(s.path(digest)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// Get implements Blobs. The content is verified against its digest on every read.
func (s *FSBlobs) Get(_ context.Context, digest string) ([]byte, error) {
	if !ValidDigest(digest) {
		return nil, ErrBadDigest
	}
	content, err := os.ReadFile(s.path(digest))
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrBlobNotFound
	}
	if err != nil {
		return nil, err
	}
	if Digest(content) != digest {
		return nil, fmt.Errorf("%w: %s is corrupt", ErrDigestMismatch, digest)
	}
	return content, nil
}

// Has implements Blobs.
func (s *FSBlobs) Has(_ context.Context, digest string) (bool, error) {
	if !ValidDigest(digest) {
		return false, ErrBadDigest
	}
	f, err := os.Open(s.path(digest))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer f.Close()
	// A damaged file counts as missing, so that storing or uploading the content repairs it.
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return false, err
	}
	return hex.EncodeToString(h.Sum(nil)) == digest, nil
}

// Size implements Blobs: the length of an intact file, which Has verifies.
func (s *FSBlobs) Size(ctx context.Context, digest string) (int64, bool, error) {
	ok, err := s.Has(ctx, digest)
	if err != nil || !ok {
		return 0, false, err
	}
	info, err := os.Stat(s.path(digest))
	if errors.Is(err, os.ErrNotExist) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	return info.Size(), true, nil
}
