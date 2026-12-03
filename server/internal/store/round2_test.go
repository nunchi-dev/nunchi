package store

import (
	"bytes"
	"context"
	"errors"
	"os"
	"slices"
	"testing"
	"time"
)

// Regression tests for the second review round: blob size checks that never read the content,
// concatenations kept as parts lists, evidence that outlives a racing or failed opt-in, the feed's
// page scan and byte budgets.

// Size and Has report a stored blob from its file's metadata alone; a damaged file is found when
// the content is read.
func TestFSBlobsSizeIsAStat(t *testing.T) {
	ctx := context.Background()
	b, err := NewFSBlobs(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	content := bytes.Repeat([]byte("evidence "), 1000)
	d, err := b.Put(ctx, content)
	if err != nil {
		t.Fatal(err)
	}
	if n, ok, err := b.Size(ctx, d); !ok || err != nil || n != int64(len(content)) {
		t.Fatalf("Size = %d %v %v", n, ok, err)
	}
	if n, ok, err := b.Size(ctx, Digest([]byte("absent"))); ok || err != nil || n != 0 {
		t.Errorf("Size(absent) = %d %v %v", n, ok, err)
	}
	if _, _, err := b.Size(ctx, "not-a-digest"); !errors.Is(err, ErrBadDigest) {
		t.Errorf("Size(bad digest): %v", err)
	}
	// Damaged in place, the file keeps its size: Size and Has still find it, as they read no
	// content, and Get reports the damage.
	if err := os.WriteFile(b.path(d), bytes.Repeat([]byte("x"), len(content)), 0o600); err != nil {
		t.Fatal(err)
	}
	if n, ok, err := b.Size(ctx, d); !ok || err != nil || n != int64(len(content)) {
		t.Errorf("Size(damaged) = %d %v %v", n, ok, err)
	}
	if ok, err := b.Has(ctx, d); !ok || err != nil {
		t.Errorf("Has(damaged) = %v %v", ok, err)
	}
	if _, err := b.Get(ctx, d); !errors.Is(err, ErrDigestMismatch) {
		t.Errorf("Get(damaged): %v", err)
	}
}

// A concatenation is stored as a list of its parts on disk, read back whole, refreshed when stored
// again, listed by Walk, and deleted with Delete. Both stores agree on its digest and size.
func TestPutConcat(t *testing.T) {
	ctx := context.Background()
	fs, err := NewFSBlobs(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for name, b := range map[string]Blobs{"memory": NewMemoryBlobs(), "fs": fs} {
		t.Run(name, func(t *testing.T) {
			a, _ := b.Put(ctx, []byte("{\"id\":\"a\"}\n"))
			c, _ := b.Put(ctx, []byte("{\"id\":\"c\"}\n"))
			want := []byte("{\"id\":\"a\"}\n{\"id\":\"c\"}\n{\"id\":\"a\"}\n")
			d, n, err := b.PutConcat(ctx, []string{a, c, a})
			if err != nil || d != Digest(want) || n != int64(len(want)) {
				t.Fatalf("PutConcat = %s %d %v", d, n, err)
			}
			if got, err := b.Get(ctx, d); err != nil || !bytes.Equal(got, want) {
				t.Fatalf("Get = %q %v", got, err)
			}
			if size, ok, err := b.Size(ctx, d); !ok || err != nil || size != n {
				t.Errorf("Size = %d %v %v", size, ok, err)
			}
			parts, listed, err := b.Parts(ctx, d)
			if err != nil || listed != (name == "fs") || (listed && !slices.Equal(parts, []string{a, c, a})) {
				t.Errorf("Parts = %v %v %v", parts, listed, err)
			}
			if again, _, err := b.PutConcat(ctx, []string{a, c, a}); err != nil || again != d {
				t.Errorf("storing it again: %s %v", again, err)
			}
			walked := 0
			_ = b.Walk(ctx, func(digest string, _ time.Time) error {
				if digest == d {
					walked++
				}
				return nil
			})
			if walked != 1 {
				t.Errorf("Walk lists the concatenation %d times", walked)
			}
			if _, _, err := b.PutConcat(ctx, []string{a, Digest([]byte("missing"))}); !errors.Is(err, ErrBlobNotFound) {
				t.Errorf("a missing part: %v", err)
			}
			if err := b.Delete(ctx, d); err != nil {
				t.Fatal(err)
			}
			if ok, _ := b.Has(ctx, d); ok {
				t.Error("the concatenation survived Delete")
			}
			if ok, _ := b.Has(ctx, a); !ok {
				t.Error("deleting the concatenation deleted a part")
			}
		})
	}
	// On disk a concatenation is one level deep: it never lists another concatenation.
	a, _ := fs.Put(ctx, []byte("a"))
	d, _, err := fs.PutConcat(ctx, []string{a, a})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := fs.PutConcat(ctx, []string{d, a}); err == nil {
		t.Error("a nested concatenation was stored")
	}
}
