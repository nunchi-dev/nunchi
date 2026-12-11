package bundle

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"runtime"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// largeBlobs makes its contents when they are asked for, so whatever is in memory was kept by the
// reader.
type largeBlobs struct {
	size  int
	index map[string]int
	read  func(i int) // called before the content is made
}

func (b *largeBlobs) content(i int) []byte {
	content := make([]byte, b.size)
	binary.BigEndian.PutUint32(content, uint32(i))
	return content
}

func (b *largeBlobs) Get(_ context.Context, digest string) ([]byte, error) {
	i, ok := b.index[digest]
	if !ok {
		return nil, store.ErrBlobNotFound
	}
	b.read(i)
	return b.content(i), nil
}

type counter struct{ n int64 }

func (c *counter) Write(p []byte) (int, error) {
	c.n += int64(len(p))
	return len(p), nil
}

func heap() int64 {
	runtime.GC()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return int64(m.HeapAlloc)
}

// A large export holds one file at a time: before the next is read, the one before it was written
// and nothing holds it any more.
func TestExportHoldsOneFileAtATime(t *testing.T) {
	const files, size = 24, 4 << 20
	blobs := &largeBlobs{size: size, index: map[string]int{}}
	m, _ := manifest(t)
	m.Files = nil
	for i := range files {
		digest := store.Digest(blobs.content(i))
		blobs.index[digest] = i
		m.Files = append(m.Files, contract.FileEntry{Path: fmt.Sprintf("client/blobs/%02d", i), SHA256: digest, Bytes: size})
	}
	before := heap()
	for name, write := range map[string]func(w *counter) error{
		"stream": func(w *counter) error { return StreamTar(t.Context(), w, m, blobs) },
		"tar":    func(w *counter) error { return WriteTar(t.Context(), w, m, blobs) },
		"dir":    func(*counter) error { return ExportDir(t.Context(), m, blobs, t.TempDir()+"/b") },
	} {
		out, reads := &counter{}, 0
		blobs.read = func(i int) {
			reads++
			if name == "stream" && out.n < int64(i)*size {
				t.Errorf("%s: file %d is read after %d bytes were written", name, i, out.n)
			}
			// One content may still be alive where the caller's frame keeps it.
			if held := heap() - before; held > 2*size {
				t.Errorf("%s: %d bytes are held when file %d is read", name, held, i)
			}
		}
		if err := write(out); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if want := map[string]int{"stream": files}[name]; want != 0 && reads != want {
			t.Errorf("%s: %d reads of %d files", name, reads, files)
		}
	}
}

func TestSizeIsThatOfTheContents(t *testing.T) {
	m, _ := manifest(t)
	if err := Seal(m, nil); err != nil {
		t.Fatal(err)
	}
	data, err := EncodeManifest(m)
	if err != nil {
		t.Fatal(err)
	}
	want := int64(len(data))
	for _, f := range m.Files {
		want += f.Bytes
	}
	if got, err := Size(m); err != nil || got != want || len(m.Files) == 0 {
		t.Errorf("Size = %d, %v, want %d", got, err, want)
	}
}

// lossyBlobs serves what it is told to instead of some contents.
type lossyBlobs struct {
	*store.MemoryBlobs
	instead map[string][]byte // nil: gone
}

func (b lossyBlobs) Get(ctx context.Context, digest string) ([]byte, error) {
	if content, ok := b.instead[digest]; ok && content != nil {
		return content, nil
	} else if ok {
		return nil, store.ErrBlobNotFound
	}
	return b.MemoryBlobs.Get(ctx, digest)
}

func (b lossyBlobs) Size(ctx context.Context, digest string) (int64, bool, error) {
	if content, ok := b.instead[digest]; ok {
		return int64(len(content)), content != nil, nil
	}
	return b.MemoryBlobs.Size(ctx, digest)
}

// A file that is missing or damaged is never written: StreamTar stops before it, WriteTar and
// ExportDir write nothing at all. Check finds what can be found without reading.
func TestDamagedFilesAreNotExported(t *testing.T) {
	ctx := context.Background()
	m, blobs := manifest(t)
	if err := Seal(m, nil); err != nil {
		t.Fatal(err)
	}
	if err := Check(ctx, m, blobs); err != nil {
		t.Errorf("Check of a whole bundle: %v", err)
	}
	last := m.Files[len(m.Files)-1]
	for name, c := range map[string]struct {
		content []byte
		checked bool
	}{
		"missing":             {nil, true},
		"other size":          {[]byte("FORGED"), true},
		"same size":           {bytes.Repeat([]byte("X"), int(last.Bytes)), false},
		"empty for something": {[]byte{}, true},
	} {
		damaged := lossyBlobs{blobs, map[string][]byte{last.SHA256: c.content}}
		if err := Check(ctx, m, damaged); (err != nil) != c.checked {
			t.Errorf("%s: Check = %v", name, err)
		}
		var out bytes.Buffer
		if err := StreamTar(ctx, &out, m, damaged); err == nil {
			t.Errorf("%s: StreamTar succeeded", name)
		}
		if strings.Contains(out.String(), last.Path+"\x00") || len(c.content) > 0 && bytes.Contains(out.Bytes(), c.content) {
			t.Errorf("%s: StreamTar wrote the file", name)
		}
		out.Reset()
		if err := WriteTar(ctx, &out, m, damaged); err == nil || out.Len() > 0 {
			t.Errorf("%s: WriteTar = %v after %d bytes", name, err, out.Len())
		}
		dir := t.TempDir() + "/b"
		if err := ExportDir(ctx, m, damaged, dir); err == nil {
			t.Errorf("%s: ExportDir succeeded", name)
		}
		if _, err := ReadDir(dir, nil); err == nil {
			t.Errorf("%s: ExportDir wrote a bundle", name)
		}
	}
	m.Files[0].Path = "client/../../etc/passwd"
	if err := Check(ctx, m, blobs); err == nil {
		t.Error("Check accepts a path that leaves the bundle")
	}
}

// Whoever wanted the bundle is gone: no further file is read.
func TestExportEndsWithItsContext(t *testing.T) {
	m, blobs := manifest(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := StreamTar(ctx, io.Discard, m, blobs); err == nil {
		t.Error("the export went on")
	}
}
