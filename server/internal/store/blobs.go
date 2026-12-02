package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"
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

// MemoryBlobs is an in-process Blobs.
type MemoryBlobs struct {
	mu sync.RWMutex
	m  map[string][]byte
}

var _ Blobs = (*MemoryBlobs)(nil)

// NewMemoryBlobs returns an empty in-process blob store.
func NewMemoryBlobs() *MemoryBlobs { return &MemoryBlobs{m: make(map[string][]byte)} }

// Put implements Blobs.
func (s *MemoryBlobs) Put(_ context.Context, content []byte) (string, error) {
	d := Digest(content)
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.m[d]; !ok {
		s.m[d] = slices.Clone(content)
	}
	return d, nil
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
	if _, err := os.Stat(final); err == nil {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(final), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Join(s.dir, "tmp"), digest[:8]+"-*")
	if err != nil {
		return err
	}
	_, werr := tmp.Write(content)
	cerr := tmp.Close()
	if werr != nil || cerr != nil {
		os.Remove(tmp.Name())
		return errors.Join(werr, cerr)
	}
	if err := os.Rename(tmp.Name(), final); err != nil {
		os.Remove(tmp.Name())
		if _, statErr := os.Stat(final); statErr == nil {
			return nil // a concurrent writer stored the same content
		}
		return err
	}
	return nil
}

// PutStream implements Blobs.
func (s *FSBlobs) PutStream(_ context.Context, want string, r io.Reader, max int64) (int64, error) {
	content, err := readLimited(want, r, max)
	if err != nil {
		return 0, err
	}
	return int64(len(content)), s.write(want, content)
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
	_, err := os.Stat(s.path(digest))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}
