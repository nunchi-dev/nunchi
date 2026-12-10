package store

import (
	"context"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// DeleteIfOlder removes a blob only when it was last stored or touched before the cutoff, and
// Touch refreshes stored blobs (a concatenation with its parts) and names the missing ones.
func TestTouchAndDeleteIfOlder(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	fs, err := NewFSBlobs(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	fs.Now = clock
	mem := NewMemoryBlobs()
	mem.Now = clock
	for name, s := range map[string]Blobs{"memory": mem, "fs": fs} {
		t.Run(name, func(t *testing.T) {
			start := now
			old, _ := s.Put(ctx, []byte("old "+name))
			kept, _ := s.Put(ctx, []byte("touched "+name))
			a, _ := s.Put(ctx, []byte("part a "+name))
			b, _ := s.Put(ctx, []byte("part b "+name))
			cat, _, err := s.PutConcat(ctx, []string{a, b})
			if err != nil {
				t.Fatal(err)
			}
			now = now.Add(2 * time.Hour)
			cutoff := now.Add(-time.Hour)
			gone := strings.Repeat("e", 64)
			missing, err := s.Touch(ctx, kept, cat, gone)
			if err != nil || !slices.Equal(missing, []string{gone}) {
				t.Errorf("Touch = %v, %v", missing, err)
			}
			touched := []string{kept, cat}
			if name == "fs" { // a parts list needs its parts; memory keeps the concatenation whole
				touched = append(touched, a, b)
			}
			for _, d := range touched {
				if deleted, err := s.DeleteIfOlder(ctx, d, cutoff); deleted || err != nil {
					t.Errorf("a touched blob was deleted: %v, %v", deleted, err)
				}
			}
			if deleted, err := s.DeleteIfOlder(ctx, old, cutoff); !deleted || err != nil {
				t.Errorf("DeleteIfOlder of a blob stored at %v = %v, %v", start, deleted, err)
			}
			if ok, _ := s.Has(ctx, old); ok {
				t.Error("the old blob is still there")
			}
			if deleted, err := s.DeleteIfOlder(ctx, old, cutoff); deleted || err != nil {
				t.Errorf("DeleteIfOlder of a missing blob = %v, %v", deleted, err)
			}
		})
	}
}

// A blob that is stored whole and was also kept as a parts list is whole: storing it whole drops
// the list, Walk reports it once, and it may be a part of another concatenation (review finding
// server-store-bundle-r3-1).
func TestFSBlobsStoredWholeAndAsAList(t *testing.T) {
	ctx := context.Background()
	s, err := NewFSBlobs(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a, _ := s.Put(ctx, []byte("{\"id\":\"a\"}\n"))
	b, _ := s.Put(ctx, []byte("{\"id\":\"b\"}\n"))
	d, _, err := s.PutConcat(ctx, []string{a, b})
	if err != nil {
		t.Fatal(err)
	}
	whole := []byte("{\"id\":\"a\"}\n{\"id\":\"b\"}\n")
	// Both forms on disk, as an earlier version could leave them.
	if err := os.WriteFile(s.path(d), whole, 0o600); err != nil {
		t.Fatal(err)
	}
	walked := func() int {
		n := 0
		_ = s.Walk(ctx, func(digest string, _ time.Time) error {
			if digest == d {
				n++
			}
			return nil
		})
		return n
	}
	if n := walked(); n != 1 {
		t.Errorf("Walk reported the blob %d times", n)
	}
	if _, nested, err := s.Parts(ctx, d); nested || err != nil {
		t.Errorf("Parts of a blob stored whole = %v, %v", nested, err)
	}
	if _, _, err := s.PutConcat(ctx, []string{d, a}); err != nil {
		t.Errorf("a whole blob as a part: %v", err)
	}
	if _, err := s.Put(ctx, whole); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(s.path(d) + catSuffix); !os.IsNotExist(err) {
		t.Errorf("the parts list outlived the whole file: %v", err)
	}
}

// A blob that is stored while a collection deletes it is kept, whole or as a part of a list.
func TestStoresRaceDeletions(t *testing.T) {
	ctx := context.Background()
	s, err := NewFSBlobs(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour)
	cutoff := time.Now().Add(-time.Minute)
	for i := range 200 {
		part, err := s.Put(ctx, []byte("a part"))
		if err != nil {
			t.Fatal(err)
		}
		list, _, err := s.PutConcat(ctx, []string{part, part})
		if err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{s.path(part), s.path(list) + catSuffix} {
			if err := os.Chtimes(path, old, old); err != nil {
				t.Fatal(err)
			}
		}
		var wg sync.WaitGroup
		var put, concat error
		wg.Go(func() { _, put = s.Put(ctx, []byte("a part")) })
		wg.Go(func() { _, _, concat = s.PutConcat(ctx, []string{part, part}) })
		for _, d := range []string{part, list} {
			wg.Go(func() { // on Windows, a file that is being read is not deleted
				if _, err := s.DeleteIfOlder(ctx, d, cutoff); err != nil && runtime.GOOS != "windows" {
					t.Error(err)
				}
			})
		}
		wg.Wait()
		if ok, err := s.Has(ctx, part); put != nil || !ok || err != nil {
			t.Fatalf("round %d: the part is stored: %v, %v, %v", i, ok, put, err)
		}
		if ok, err := s.Has(ctx, list); concat == nil && (!ok || err != nil) {
			t.Fatalf("round %d: the list is stored: %v, %v", i, ok, err)
		}
	}
}
