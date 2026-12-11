package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

// Regression tests for the fourth review round of the store.

// A concatenation is as young as its parts: storing it again refreshes them. One that lost a
// part is not stored, and touching it does not make it live longer (server-store-bundle-r4-2,
// server-ingest-api-2).
func TestConcatenationGoesWithItsParts(t *testing.T) {
	ctx := context.Background()
	fs, err := NewFSBlobs(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)
	fs.Now = func() time.Time { return now }
	a, _ := fs.Put(ctx, []byte("part a"))
	b, _ := fs.Put(ctx, []byte("part b"))
	cat, size, err := fs.PutConcat(ctx, []string{a, b})
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(50 * time.Minute)
	if again, _, err := fs.PutConcat(ctx, []string{a, b}); err != nil || again != cat {
		t.Fatalf("stored again as %s, %v", again, err)
	}
	now = now.Add(30 * time.Minute)
	for _, d := range []string{a, b, cat} {
		if gone, err := fs.DeleteIfOlder(ctx, d, now.Add(-time.Hour)); gone || err != nil {
			t.Errorf("a blob of a concatenation stored again 30 minutes ago was deleted: %v", err)
		}
	}

	// A list whose part is gone, as an earlier version left them.
	if err := fs.Delete(ctx, a); err != nil {
		t.Fatal(err)
	}
	if n, ok, err := fs.Size(ctx, cat); ok || err != nil {
		t.Errorf("a concatenation without a part has size %d of %d, %v", n, size, err)
	}
	if ok, err := fs.Has(ctx, cat); ok || err != nil {
		t.Errorf("a concatenation without a part is stored, %v", err)
	}
	now = now.Add(2 * time.Hour)
	if missing, err := fs.Touch(ctx, cat); err != nil || !slices.Equal(missing, []string{cat}) {
		t.Errorf("Touch = %v, %v", missing, err)
	}
	if gone, err := fs.DeleteIfOlder(ctx, cat, now.Add(-time.Hour)); !gone || err != nil {
		t.Errorf("the touch kept a list without its part: %v, %v", gone, err)
	}
	// The content may come back.
	if _, err := fs.Put(ctx, []byte("part a")); err != nil {
		t.Fatal(err)
	}
	if again, _, err := fs.PutConcat(ctx, []string{a, b}); err != nil || again != cat {
		t.Fatalf("stored again as %s, %v", again, err)
	}
	if data, err := fs.Get(ctx, cat); err != nil || string(data) != "part apart b" {
		t.Errorf("read back %q, %v", data, err)
	}
}

// cancelOn cancels a context once a set takes a member under a key with the given suffix.
type cancelOn struct {
	Backend
	suffix string
	cancel context.CancelFunc
}

func (b *cancelOn) AddMembers(ctx context.Context, key string, ttl time.Duration, members ...string) error {
	err := b.Backend.AddMembers(ctx, key, ttl, members...)
	if strings.HasSuffix(key, b.suffix) {
		b.cancel()
	}
	return err
}

// A client that goes away while its connection is bound leaves no session that lists a
// connection whose record then expires: the session could never be sealed again
// (server-store-bundle-r4-3).
func TestBindConnSurvivesTheClient(t *testing.T) {
	for _, suffix := range []string{":refs", ":sids", ":conns"} {
		clk := &clock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
		mr := miniredis.RunT(t)
		client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
		t.Cleanup(func() { client.Close() })
		hook := &cancelOn{Backend: NewRedisBackend(client, "t:"), suffix: suffix}
		s := New(hook, NewMemoryBlobs(), Options{Now: clk.Now})
		ctx := context.Background()
		sid := NewID("s")
		if _, _, err := s.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		if err := s.OpenConn(ctx, Conn{ID: "c_1", Transport: "tcp"}); err != nil {
			t.Fatal(err)
		}
		request, cancel := context.WithCancel(ctx)
		hook.cancel = cancel
		err := s.BindConn(request, "c_1", sid)
		hook.cancel = func() {}
		clk.Advance(11 * time.Minute)
		mr.FastForward(11 * time.Minute)
		if conns, cerr := s.SessionConns(ctx, sid); cerr != nil || len(conns) != 1 {
			t.Errorf("cancelled after %s (%v): %d connections, %v", suffix, err, len(conns), cerr)
		}
	}
}

// membersHook calls hook after the first read of a set with the given suffix.
type membersHook struct {
	Backend
	suffix string
	hook   func()
}

func (b *membersHook) Members(ctx context.Context, key string) ([]string, error) {
	v, err := b.Backend.Members(ctx, key)
	if hook := b.hook; hook != nil && strings.HasSuffix(key, b.suffix) {
		b.hook = nil
		hook()
	}
	return v, err
}

// A series observation stored while its session is deleted leaves nothing behind, and the count
// of a series expires with its observations (server-store-bundle-r4-4).
func TestSeriesGoesWithItsSession(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		hooked := &membersHook{Backend: s.b, suffix: ":dropped-kinds"} // read while a deletion gathers its keys
		s.b = hooked
		query := func(nonce string) error {
			return s.ObserveNonceSeries(ctx, nonce, Observation{Kind: ObservationDNS, Data: json.RawMessage(`{"type":"query"}`)}, "dns", "192.0.2.0/24", 8)
		}
		start := func() (sid, nonce string) {
			sid = NewID("s")
			if _, _, err := s.StartSession(ctx, sid); err != nil {
				t.Fatal(err)
			}
			nonce, err := s.IssueNonce(ctx, sid)
			if err != nil {
				t.Fatal(err)
			}
			return sid, nonce
		}
		left := func(nonce string) (keys []string) {
			for _, key := range []string{seriesKey(nonce, "dns", "seq"), seriesKey(nonce, "dns", "1")} {
				if _, ok, _ := hooked.Backend.Get(ctx, key); ok {
					keys = append(keys, key)
				}
			}
			return keys
		}

		sid, nonce := start()
		hooked.hook = func() {
			if err := query(nonce); err != nil {
				t.Fatal(err)
			}
		}
		if err := s.deleteWhole(ctx, sid); err != nil {
			t.Fatal(err)
		}
		if keys := left(nonce); len(keys) != 0 {
			t.Errorf("the deletion left %v", keys)
		}

		_, kept := start()
		if err := query(kept); err != nil {
			t.Fatal(err)
		}
		if keys := left(kept); len(keys) != 2 {
			t.Fatalf("a series keeps %v", keys)
		}
		advance(400 * 24 * time.Hour)
		if keys := left(kept); len(keys) != 0 {
			t.Errorf("400 days later there is still %v", keys)
		}
	})
}

// The two keys of a numbered observation share a Redis Cluster hash slot: the same hash tag
// (server-store-bundle-r4-5).
func TestSeriesKeysShareASlot(t *testing.T) {
	tag := func(key string) string {
		_, rest, ok := strings.Cut(key, "{")
		name, _, closed := strings.Cut(rest, "}")
		if !ok || !closed || name == "" {
			t.Fatalf("%q has no hash tag", key)
		}
		return name
	}
	if a, b := tag(seriesKey("n_1", "dns", "seq")), tag(nonceKey("n_1", ":obs")); a != b {
		t.Errorf("hash tags %q and %q", a, b)
	}
}

// A feed cursor from before the state was lost is answered ErrFeedExpired: the new items count
// from 1 again, and reading on from the old number would pass them over (server-ingest-api-r4-5).
func TestFeedCursorEndsWithItsState(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	fresh := func() *Store { return New(NewMemoryBackend(clock), NewMemoryBlobs(), Options{Now: clock}) }
	fill := func(s *Store, n int) string {
		t.Helper()
		for range n {
			if err := s.AppendFeed(ctx, FeedItem{SID: "s_1", Type: FeedSealed}); err != nil {
				t.Fatal(err)
			}
		}
		_, next, err := s.Feed(ctx, "", 1000)
		if err != nil {
			t.Fatal(err)
		}
		return next
	}
	before := fresh()
	start := fill(before, 0) // a cursor of an empty feed
	cursor := fill(before, 5)
	if items, _, err := before.Feed(ctx, start, 10); err != nil || len(items) != 5 {
		t.Errorf("the feed's own cursor reads %d items, %v", len(items), err)
	}
	now = now.Add(time.Minute) // a restart with in-memory state
	after := fresh()
	for _, n := range []int{0, 3, 10} { // fewer items than the cursor passed, and more
		fill(after, n)
		for _, old := range []string{start, cursor} {
			if items, _, err := after.Feed(ctx, old, 10); !errors.Is(err, ErrFeedExpired) {
				t.Errorf("with %d new items, the old cursor %q reads %d, %v", n, old, len(items), err)
			}
		}
	}
	for _, bad := range []string{"x", "20261204.1", "20261204.1.!", "20261204.-1.a", "20261204.1.a.b"} {
		if _, _, err := after.Feed(ctx, bad, 10); !errors.Is(err, ErrBadCursor) {
			t.Errorf("cursor %q: %v", bad, err)
		}
	}
}

// The two atomic steps of a connection's sessions: a member joins a set only while the guard
// exists, the set's life is never cut short, and whoever empties it deletes the keys.
func TestGuardedSets(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		b := s.b
		join := func(member string, ttl time.Duration) bool {
			t.Helper()
			ok, err := b.AddMemberIf(ctx, "{x}guard", "{x}set", member, ttl)
			if err != nil {
				t.Fatal(err)
			}
			return ok
		}
		leave := func(member string) bool {
			t.Helper()
			last, err := b.RemoveLastMember(ctx, "{x}set", member, "{x}guard", "{x}other")
			if err != nil {
				t.Fatal(err)
			}
			return last
		}
		if join("a", time.Hour) || keyExists(b, "{x}set") {
			t.Error("a member joined without the guard")
		}
		for _, key := range []string{"{x}guard", "{x}other"} {
			if err := b.Set(ctx, key, []byte("1"), 0); err != nil {
				t.Fatal(err)
			}
		}
		if !join("a", time.Hour) || !join("b", time.Minute) {
			t.Error("a member did not join")
		}
		advance(30 * time.Minute)
		if n, _ := b.CountMembers(ctx, "{x}set"); n != 2 {
			t.Errorf("after 30 minutes the set has %d members", n)
		}
		if leave("stranger") || leave("a") || !keyExists(b, "{x}guard") {
			t.Error("the guard went before the last member")
		}
		if leave("a") || !leave("b") || keyExists(b, "{x}guard") || keyExists(b, "{x}other") || keyExists(b, "{x}set") {
			t.Error("the last member left the keys")
		}
		if leave("b") {
			t.Error("a member left twice")
		}
		for _, key := range []string{"{x}guard", "{x}set"} {
			if err := b.Set(ctx, key, []byte("text"), 0); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := b.AddMemberIf(ctx, "{x}guard", "{x}set", "a", time.Hour); !errors.Is(err, ErrWrongType) {
			t.Errorf("joining a text: %v", err)
		}
		if _, err := b.RemoveLastMember(ctx, "{x}set", "a"); !errors.Is(err, ErrWrongType) {
			t.Errorf("leaving a text: %v", err)
		}
	})
}
