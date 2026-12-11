package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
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
	"strings"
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
	// PutConcat stores the concatenation of stored blobs, in order, and returns its digest and
	// size. A store may keep it as a list of its parts rather than a copy of their bytes, so a
	// file that grows by appending (a session's client/signals.jsonl, resealed with every
	// payload) costs the bytes of its new part, not a full copy each time.
	PutConcat(ctx context.Context, parts []string) (digest string, size int64, err error)
	// Parts returns the parts of a blob that PutConcat keeps as a list; ok is false for a blob
	// kept whole. Whoever keeps such a blob must keep its parts: blob collection marks them.
	Parts(ctx context.Context, digest string) (parts []string, ok bool, err error)
	// Get returns a blob's content after checking it against its digest: a damaged file is
	// reported (ErrDigestMismatch), never returned.
	Get(ctx context.Context, digest string) ([]byte, error)
	// Has and Size report a stored blob without reading it, so that they cost the same whatever
	// its size. Integrity is checked when the content is read (Get) and whenever it is stored
	// again (Put, PutStream), which rewrites a damaged copy.
	Has(ctx context.Context, digest string) (bool, error)
	Size(ctx context.Context, digest string) (size int64, ok bool, err error)
	// Walk calls fn for every blob with the time it was last stored: storing existing content
	// again refreshes it, so a blob that a new bundle references is never older than that bundle.
	Walk(ctx context.Context, fn func(digest string, storedAt time.Time) error) error
	// Touch refreshes the stored time of blobs as storing them again would, without reading or
	// writing their content, and returns the digests that are not stored. A write that makes a
	// session reference a blob it did not store itself (binding a connection to its captures, a
	// payload declaring an upload that is already here) touches it, so that a collection already
	// under way keeps it (DeleteIfOlder). Touching a concatenation touches its parts.
	Touch(ctx context.Context, digests ...string) (missing []string, err error)
	// DeleteIfOlder removes a blob unless it was stored or touched at or after cutoff, and reports
	// whether it removed it. It reads the stored time again under the store's lock, so a store or
	// touch in the same process either comes first and keeps the blob, or comes after and finds
	// it gone.
	DeleteIfOlder(ctx context.Context, digest string, cutoff time.Time) (bool, error)
	// Delete removes a blob; a missing one is not an error.
	Delete(ctx context.Context, digest string) error
	// DropUnfinished removes what stores that began before cutoff have not finished: their process
	// died.
	DropUnfinished(ctx context.Context, cutoff time.Time) error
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

// concatParts returns the concatenation of parts read with get, checking that no part is itself
// kept as a list: a concatenation is one level deep.
func concatParts(ctx context.Context, b Blobs, parts []string) ([]byte, error) {
	var buf bytes.Buffer
	for _, p := range parts {
		if _, nested, err := b.Parts(ctx, p); err != nil {
			return nil, err
		} else if nested {
			return nil, fmt.Errorf("store: part %s is itself a concatenation", p)
		}
		content, err := b.Get(ctx, p)
		if err != nil {
			return nil, err
		}
		buf.Write(content)
	}
	return buf.Bytes(), nil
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

// PutConcat implements Blobs. An in-process store keeps the concatenation whole.
func (s *MemoryBlobs) PutConcat(ctx context.Context, parts []string) (string, int64, error) {
	content, err := concatParts(ctx, s, parts)
	if err != nil {
		return "", 0, err
	}
	d, err := s.Put(ctx, content)
	return d, int64(len(content)), err
}

// Parts implements Blobs: an in-process store keeps every blob whole.
func (s *MemoryBlobs) Parts(context.Context, string) ([]string, bool, error) {
	return nil, false, nil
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

// DropUnfinished implements Blobs: the process that stores is the one that has the blobs.
func (s *MemoryBlobs) DropUnfinished(context.Context, time.Time) error { return nil }

// Touch implements Blobs.
func (s *MemoryBlobs) Touch(_ context.Context, digests ...string) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var missing []string
	now := s.now()
	for _, d := range digests {
		if _, ok := s.m[d]; ok {
			s.at[d] = now
		} else {
			missing = append(missing, d)
		}
	}
	return missing, nil
}

// DeleteIfOlder implements Blobs.
func (s *MemoryBlobs) DeleteIfOlder(_ context.Context, digest string, cutoff time.Time) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	at, ok := s.at[digest]
	if !ok || !at.Before(cutoff) {
		return false, nil
	}
	delete(s.m, digest)
	delete(s.at, digest)
	return true, nil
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
// A concatenation (PutConcat) is kept as a list of its parts in <d>.cat, unless the same content
// is also stored whole: storing it whole removes the list.
//
// A blob's stored time is its file's modification time. Now, when set, is the clock that stores
// and touches set it to. Stores and touches share mu while they date a file or put it in its
// place; DeleteIfOlder holds it alone, so its check and removal are one step against them. No one
// reads, hashes or writes content under it: every store would wait for that.
type FSBlobs struct {
	dir string
	Now func() time.Time
	mu  sync.RWMutex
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

func (s *FSBlobs) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// whole reports whether digest is stored as a file of its own.
func (s *FSBlobs) whole(digest string) bool {
	_, err := os.Stat(s.path(digest))
	return err == nil
}

// catSuffix names the file that keeps a concatenation as the list of its parts.
const catSuffix = ".cat"

// catalog is the content of a <digest>.cat file.
type catalog struct {
	Size  int64    `json:"size"`
	Parts []string `json:"parts"`
}

// readCatalog returns the parts list of digest; ok is false when there is none.
func (s *FSBlobs) readCatalog(digest string) (catalog, bool, error) {
	data, err := os.ReadFile(s.path(digest) + catSuffix)
	if errors.Is(err, os.ErrNotExist) {
		return catalog{}, false, nil
	}
	if err != nil {
		return catalog{}, false, err
	}
	var c catalog
	if err := json.Unmarshal(data, &c); err != nil {
		return catalog{}, false, fmt.Errorf("store: parts list of %s: %w", digest, err)
	}
	return c, true, nil
}

// PutConcat implements Blobs. It reads the parts once to compute the digest, checking each, and
// writes a small parts list, never a copy of their bytes.
func (s *FSBlobs) PutConcat(ctx context.Context, parts []string) (string, int64, error) {
	h := sha256.New()
	var size int64
	for _, p := range parts {
		if !ValidDigest(p) {
			return "", 0, ErrBadDigest
		}
		if _, nested, err := s.Parts(ctx, p); err != nil {
			return "", 0, err
		} else if nested {
			return "", 0, fmt.Errorf("store: part %s is itself a concatenation", p)
		}
		n, err := s.hashPart(p, h)
		if err != nil {
			return "", 0, err
		}
		size += n
	}
	digest := hex.EncodeToString(h.Sum(nil))
	data, err := json.Marshal(catalog{Size: size, Parts: parts})
	if err != nil {
		return "", 0, err
	}
	if info, err := os.Stat(s.path(digest)); err == nil && info.Size() == size && s.date(s.path(digest)) == nil {
		return digest, size, nil // stored whole already: refreshed like Put does
	}
	// The parts are stored again with their list: a list younger than its parts would outlive
	// them, and name blobs that a collection deleted.
	for _, p := range parts {
		if err := s.date(s.path(p)); err != nil {
			return "", 0, fmt.Errorf("store: part %s: %w", p, err)
		}
	}
	if cat := s.path(digest) + catSuffix; !intact(cat, data) || s.date(cat) != nil {
		return digest, size, s.writeFile(cat, digest, data)
	}
	return digest, size, nil
}

// date makes the stored time of a file now. It fails when the file is gone.
func (s *FSBlobs) date(path string) error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	now := s.now()
	return os.Chtimes(path, now, now)
}

// hashPart adds the content of a stored part to h and checks it against its digest.
func (s *FSBlobs) hashPart(digest string, h io.Writer) (int64, error) {
	f, err := os.Open(s.path(digest))
	if errors.Is(err, os.ErrNotExist) {
		return 0, ErrBlobNotFound
	}
	if err != nil {
		return 0, err
	}
	defer f.Close()
	own := sha256.New()
	n, err := io.Copy(io.MultiWriter(h, own), f)
	if err != nil {
		return 0, err
	}
	if hex.EncodeToString(own.Sum(nil)) != digest {
		return 0, fmt.Errorf("%w: %s is corrupt", ErrDigestMismatch, digest)
	}
	return n, nil
}

// Parts implements Blobs. A blob stored whole is whole, even when a parts list of the same
// content was left behind.
func (s *FSBlobs) Parts(_ context.Context, digest string) ([]string, bool, error) {
	if !ValidDigest(digest) {
		return nil, false, ErrBadDigest
	}
	if s.whole(digest) {
		return nil, false, nil
	}
	c, ok, err := s.readCatalog(digest)
	return c.Parts, ok, err
}

// Put implements Blobs.
func (s *FSBlobs) Put(_ context.Context, content []byte) (string, error) {
	d := Digest(content)
	return d, s.write(d, content)
}

// write stores content whole.
func (s *FSBlobs) write(digest string, content []byte) error {
	final := s.path(digest)
	// Stored again, it is dated: young enough to survive collection. Missing, or damaged (a crash
	// before the data reached the disk, or any other corruption), it is written (again) through a
	// synced temporary file, so a repeated store repairs it.
	if !intact(final, content) || s.date(final) != nil {
		if err := s.writeFile(final, digest, content); err != nil {
			return err
		}
	}
	// Stored whole now: a parts list of the same content is no longer needed.
	if err := os.Remove(final + catSuffix); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// writeFile writes content to final through a synced temporary file and a rename, dated now.
func (s *FSBlobs) writeFile(final, digest string, content []byte) error {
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
	if err := s.place(tmp.Name(), final); err != nil {
		os.Remove(tmp.Name())
		if intact(final, content) && s.date(final) == nil {
			return nil // a concurrent writer stored the same content
		}
		return err
	}
	return syncDir(filepath.Dir(final))
}

// place gives a temporary file its name, dated now.
func (s *FSBlobs) place(tmp, final string) error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	now := s.now()
	if err := os.Chtimes(tmp, now, now); err != nil {
		return err
	}
	return os.Rename(tmp, final)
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

// Touch implements Blobs.
func (s *FSBlobs) Touch(_ context.Context, digests ...string) ([]string, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	now := s.now()
	var missing []string
	for _, d := range digests {
		if !ValidDigest(d) {
			return missing, ErrBadDigest
		}
		ok, err := s.touch(d, now)
		if err != nil {
			return missing, err
		}
		if !ok {
			missing = append(missing, d)
		}
	}
	return missing, nil
}

// touch refreshes one blob: its file, or its parts list and every part. ok is false when the blob
// or one of its parts is not stored.
func (s *FSBlobs) touch(digest string, now time.Time) (bool, error) {
	err := os.Chtimes(s.path(digest), now, now)
	if !errors.Is(err, fs.ErrNotExist) {
		return err == nil, err
	}
	c, ok, err := s.readCatalog(digest)
	if err != nil || !ok {
		return false, err
	}
	if ok, err := s.complete(digest, c); err != nil || !ok {
		return false, err // a list without its parts is left to age
	}
	var paths []string
	for _, p := range c.Parts {
		paths = append(paths, s.path(p))
	}
	for _, path := range append(paths, s.path(digest)+catSuffix) {
		if err := os.Chtimes(path, now, now); errors.Is(err, fs.ErrNotExist) {
			return false, nil
		} else if err != nil {
			return false, err
		}
	}
	return true, nil
}

// DeleteIfOlder implements Blobs.
func (s *FSBlobs) DeleteIfOlder(_ context.Context, digest string, cutoff time.Time) (bool, error) {
	if !ValidDigest(digest) {
		return false, ErrBadDigest
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	paths := []string{s.path(digest), s.path(digest) + catSuffix}
	found := false
	for _, path := range paths {
		info, err := os.Stat(path)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return false, err
		}
		if !info.ModTime().Before(cutoff) {
			return false, nil // stored or touched since the collection began
		}
		found = true
	}
	if !found {
		return false, nil
	}
	for _, path := range paths {
		if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return false, err
		}
	}
	return true, nil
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
		name := d.Name()
		if digest, ok := strings.CutSuffix(name, catSuffix); ok {
			name = digest // a parts list stands for its concatenation
			if ValidDigest(name) && s.whole(name) {
				return nil // listed once, by the whole file
			}
		}
		if !ValidDigest(name) {
			return nil
		}
		info, err := d.Info()
		if errors.Is(err, fs.ErrNotExist) {
			return nil // deleted meanwhile
		}
		if err != nil {
			return err
		}
		return fn(name, info.ModTime())
	})
}

// DropUnfinished implements Blobs. A file is in the temporary directory for as long as it takes to
// write it.
func (s *FSBlobs) DropUnfinished(_ context.Context, cutoff time.Time) error {
	dir := filepath.Join(s.dir, "tmp")
	entries, err := os.ReadDir(dir)
	errs := []error{err}
	for _, e := range entries {
		info, err := e.Info()
		if err == nil && info.ModTime().Before(cutoff) {
			err = os.Remove(filepath.Join(dir, e.Name()))
		}
		if !errors.Is(err, fs.ErrNotExist) { // it was finished meanwhile
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// Delete implements Blobs.
func (s *FSBlobs) Delete(_ context.Context, digest string) error {
	if !ValidDigest(digest) {
		return ErrBadDigest
	}
	for _, path := range []string{s.path(digest), s.path(digest) + catSuffix} {
		if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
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
		c, ok, cerr := s.readCatalog(digest)
		if cerr != nil {
			return nil, cerr
		}
		if !ok {
			return nil, ErrBlobNotFound
		}
		if content, err = concatParts(context.Background(), s, c.Parts); err != nil {
			return nil, fmt.Errorf("store: parts of %s: %w", digest, err)
		}
	} else if err != nil {
		return nil, err
	}
	if Digest(content) != digest {
		return nil, fmt.Errorf("%w: %s is corrupt", ErrDigestMismatch, digest)
	}
	return content, nil
}

// Has implements Blobs.
func (s *FSBlobs) Has(ctx context.Context, digest string) (bool, error) {
	_, ok, err := s.Size(ctx, digest)
	return ok, err
}

// complete reports whether every part of a concatenation is stored.
func (s *FSBlobs) complete(digest string, c catalog) (bool, error) {
	for _, p := range c.Parts {
		if !ValidDigest(p) {
			return false, fmt.Errorf("store: parts list of %s names %q", digest, p)
		}
		if _, err := os.Stat(s.path(p)); errors.Is(err, fs.ErrNotExist) {
			return false, nil
		} else if err != nil {
			return false, err
		}
	}
	return true, nil
}

// Size implements Blobs: the length of an intact file, which Get verifies. A concatenation that
// lost a part is not stored.
func (s *FSBlobs) Size(_ context.Context, digest string) (int64, bool, error) {
	if !ValidDigest(digest) {
		return 0, false, ErrBadDigest
	}
	info, err := os.Stat(s.path(digest))
	if err == nil {
		return info.Size(), true, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return 0, false, err
	}
	c, ok, err := s.readCatalog(digest)
	if err != nil || !ok {
		return 0, false, err
	}
	ok, err = s.complete(digest, c)
	return c.Size, ok, err
}
