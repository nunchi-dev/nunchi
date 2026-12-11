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

// Evidence written before an opt-in outlives the longest retention even when the opt-in's
// extension of the existing keys never ran (it failed partway, or a concurrent write computed its
// lifetime before the opt-in): no key's lifetime depends on the retention read at write time.
func TestEvidenceOutlivesAFailedExtension(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s")
		sess, _, err := s.StartSession(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.ScheduleRetention(ctx, sid, sess.CreatedAt.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		c := NewID("c")
		if err := s.OpenConn(ctx, Conn{ID: c, Transport: "tcp", Remote: "192.0.2.1:50000"}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.AddCapture(ctx, c, CaptureTLSClientHello, "application/octet-stream", []byte(c), nil); err != nil {
			t.Fatal(err)
		}
		if err := s.BindConn(ctx, c, sid); err != nil {
			t.Fatal(err)
		}
		nonce, _ := s.IssueNonce(ctx, sid)
		if err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")); err != nil {
			t.Fatal(err)
		}
		storePayload(t, s, sid, "0192f4a1-7b3c-7e2d-9a10-000000000031", nonce)
		if err := s.SetSessionNotes(ctx, sid, map[string]string{"visitors": "[]"}); err != nil {
			t.Fatal(err)
		}
		// The opt-in records its new end and nothing else: keepSession never ran.
		if err := s.fileRetention(ctx, sid, sess.CreatedAt.Add(30*24*time.Hour), s.now()); err != nil {
			t.Fatal(err)
		}
		advance(29 * 24 * time.Hour)
		if conns, err := s.SessionConns(ctx, sid); err != nil || len(conns) != 1 || len(conns[0].Captures) != 1 {
			t.Errorf("day 29: conns = %v, %v", conns, err)
		}
		if segs, err := s.Segments(ctx, sid); err != nil || len(segs) != 1 {
			t.Errorf("day 29: segments = %d, %v", len(segs), err)
		}
		if obs, _, err := s.SealableObservations(ctx, sid); err != nil || len(obs) != 1 {
			t.Errorf("day 29: observations = %d, %v", len(obs), err)
		}
		if _, ok, _ := s.Session(ctx, sid); !ok {
			t.Error("day 29: the session record expired before its retention")
		}
		if notes, _ := s.SessionNotes(ctx, sid); len(notes) != 1 {
			t.Errorf("day 29: notes = %v", notes)
		}
	})
}

// countingBackend notes the lists of a backend that were read and had items.
type countingBackend struct {
	Backend
	lists map[string]bool
}

func (b *countingBackend) ListRange(ctx context.Context, key string, start, count int) ([][]byte, int, error) {
	items, n, err := b.Backend.ListRange(ctx, key, start, count)
	if len(items) > 0 {
		b.lists[key] = true
	}
	return items, n, err
}

// A page of the feed reads the day lists in order and stops one day after the page filled, instead
// of reading every kept day for every page.
func TestFeedPageStopsEarly(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		var sids []string
		for day := range 6 {
			for range 3 {
				sid := NewID("s")
				sids = append(sids, sid)
				manifest := Digest([]byte(sid))
				if err := s.AppendFeed(ctx, FeedItem{SID: sid, Type: FeedSealed, Manifest: &manifest}); err != nil {
					t.Fatal(err)
				}
			}
			if day < 5 {
				advance(24 * time.Hour)
			}
		}
		counter := &countingBackend{Backend: s.b, lists: map[string]bool{}}
		s.b = counter
		var got []string
		cursor := ""
		for page := 0; page < 10; page++ {
			items, next, err := s.Feed(ctx, cursor, 2)
			if err != nil {
				t.Fatal(err)
			}
			if len(items) == 0 {
				break
			}
			for _, it := range items {
				got = append(got, it.SID)
			}
			cursor = next
		}
		if !slices.Equal(got, sids) {
			t.Fatalf("pages = %v, want %v", got, sids)
		}
		clear(counter.lists)
		if _, _, err := s.Feed(ctx, "", 2); err != nil {
			t.Fatal(err)
		}
		if len(counter.lists) != 2 { // the day that filled the page, and the next one
			t.Errorf("the first page read the day lists %v, want 2", counter.lists)
		}
	})
}

// A byte budget charges each request and refuses once the window's total passes the limit; the
// next window starts again.
func TestAllowN(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		for i, want := range []bool{true, true, false} {
			if ok, err := s.AllowN(ctx, "bytes", "198.51.100.0/24", 400, 1000, time.Minute); err != nil || ok != want {
				t.Fatalf("charge %d: %v %v, want %v", i, ok, err, want)
			}
		}
		advance(2 * time.Minute)
		if ok, _ := s.AllowN(ctx, "bytes", "198.51.100.0/24", 400, 1000, time.Minute); !ok {
			t.Error("the next window refused")
		}
		if ok, _ := s.AllowN(ctx, "bytes", "198.51.100.0/24", 1<<40, 0, time.Minute); !ok {
			t.Error("a zero limit refused")
		}
	})
}
