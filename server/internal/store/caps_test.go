package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

// A connection takes a bounded number of captures and observations, of a bounded size; what its
// budgets refuse is counted, not stored.
func TestConnectionBudgets(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		const id = "c_budget_0001"
		if err := s.OpenConn(ctx, Conn{ID: id, Transport: "tcp"}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.AddCapture(ctx, id, CaptureSYN, "application/octet-stream", make([]byte, MaxCaptureBytes+1), nil); !errors.Is(err, ErrConnFull) {
			t.Errorf("a capture over MaxCaptureBytes: %v", err)
		}
		for i := range MaxConnCaptures {
			if _, err := s.AddCapture(ctx, id, CaptureSYN, "application/octet-stream", []byte{byte(i)}, map[string]any{"i": i}); err != nil {
				t.Fatalf("capture %d: %v", i+1, err)
			}
		}
		if _, err := s.AddCapture(ctx, id, CaptureSYN, "application/octet-stream", []byte{0xff}, nil); !errors.Is(err, ErrConnFull) {
			t.Errorf("a capture past MaxConnCaptures: %v", err)
		}
		// Capture records count in bytes too: large metas fill the budget before the count does.
		const big = "c_budget_0002"
		_ = s.OpenConn(ctx, Conn{ID: big, Transport: "tcp"})
		meta := map[string]any{"pad": strings.Repeat("m", 16<<10)}
		stored := 0
		for i := range MaxConnCaptures {
			if _, err := s.AddCapture(ctx, big, CaptureSYN, "application/octet-stream", []byte{byte(i)}, meta); err != nil {
				if !errors.Is(err, ErrConnFull) {
					t.Fatal(err)
				}
				break
			}
			stored++
		}
		if stored != MaxConnCaptureBytes/(16<<10)-1 {
			t.Errorf("%d captures of 16 KiB of meta were stored", stored)
		}

		obs := func(n int) Observation {
			return Observation{Kind: ObservationRTT, Data: json.RawMessage(`{"x":"` + strings.Repeat("r", n) + `"}`)}
		}
		if err := s.ObserveConn(ctx, id, obs(MaxObservationBytes)); !errors.Is(err, ErrConnFull) {
			t.Errorf("an observation over MaxObservationBytes: %v", err)
		}
		for i := range MaxConnObservations {
			if err := s.ObserveConn(ctx, id, obs(10)); err != nil {
				t.Fatalf("observation %d: %v", i+1, err)
			}
		}
		if err := s.ObserveConn(ctx, id, obs(10)); !errors.Is(err, ErrConnFull) {
			t.Errorf("an observation past MaxConnObservations: %v", err)
		}
		rec, ok, err := s.ConnRecord(ctx, id)
		if err != nil || !ok {
			t.Fatal(ok, err)
		}
		if len(rec.Captures) != MaxConnCaptures || len(rec.Observations) != MaxConnObservations || rec.Dropped != 4 {
			t.Errorf("%d captures, %d observations, %d dropped", len(rec.Captures), len(rec.Observations), rec.Dropped)
		}
		// A connection that keeps the byte budget for observations refuses large ones first.
		const heavy = "c_budget_0003"
		_ = s.OpenConn(ctx, Conn{ID: heavy, Transport: "tcp"})
		took := 0
		for range MaxConnObservations {
			if err := s.ObserveConn(ctx, heavy, obs(20<<10)); err != nil {
				break
			}
			took++
		}
		if took != MaxConnObservationBytes/(20<<10) {
			t.Errorf("%d observations of 20 KiB were stored", took)
		}
	})
}

// A connection lists at most MaxConnSessions sessions and notes that it served more.
func TestConnectionSessionList(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		const id = "c_keepalive_1"
		if err := s.OpenConn(ctx, Conn{ID: id, Transport: "tcp"}); err != nil {
			t.Fatal(err)
		}
		sid := func(i int) string { return fmt.Sprintf("s_page_%06d", i) }
		for i := range MaxConnSessions + 1 {
			startSessions(t, s, sid(i))
		}
		for i := range MaxConnSessions {
			if err := s.BindConn(ctx, id, sid(i)); err != nil {
				t.Fatal(err)
			}
		}
		if err := s.BindConn(ctx, id, sid(0)); err != nil { // a listed session binds again
			t.Fatal(err)
		}
		rec, _, _ := s.ConnRecord(ctx, id)
		if len(rec.Sessions) != MaxConnSessions || rec.SessionsOmitted {
			t.Fatalf("%d sessions, omitted %v", len(rec.Sessions), rec.SessionsOmitted)
		}
		if err := s.BindConn(ctx, id, sid(MaxConnSessions)); err != nil {
			t.Fatal(err)
		}
		rec, _, _ = s.ConnRecord(ctx, id)
		if len(rec.Sessions) != MaxConnSessions || !rec.SessionsOmitted {
			t.Errorf("past the limit: %d sessions, omitted %v", len(rec.Sessions), rec.SessionsOmitted)
		}
		// The session that is not listed still has the connection.
		if n, _ := s.SessionConnCount(ctx, sid(MaxConnSessions)); n != 1 {
			t.Errorf("the unlisted session has %d connections", n)
		}
	})
}

// With a VisitTTL, a session takes no probe observations past its visit: none for a nonce issued
// after it, and none of its own once the visit's last nonce can no longer probe.
func TestObservationsEndWithTheVisit(t *testing.T) {
	ctx := context.Background()
	clk := &clock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
	s := New(NewMemoryBackend(clk.Now), NewMemoryBlobs(), Options{Now: clk.Now, VisitTTL: time.Hour})
	sid := NewID("s")
	if _, _, err := s.StartSession(ctx, sid); err != nil {
		t.Fatal(err)
	}
	clk.t = clk.t.Add(55 * time.Minute)
	inVisit, _ := s.IssueNonce(ctx, sid)
	clk.t = clk.t.Add(6 * time.Minute) // past the visit, within the nonce's probe window
	if err := s.ObserveNonce(ctx, inVisit, dnsObservation("192.0.2.53")); err != nil {
		t.Errorf("a nonce issued in the visit: %v", err)
	}
	after, _ := s.IssueNonce(ctx, sid)
	if err := s.ObserveNonce(ctx, after, dnsObservation("192.0.2.53")); !errors.Is(err, ErrNonceClosed) {
		t.Errorf("a nonce issued after the visit: %v", err)
	}
	if err := s.ObserveSession(ctx, sid, dnsObservation("192.0.2.53")); err != nil {
		t.Errorf("a session observation while the visit's nonces can probe: %v", err)
	}
	clk.t = clk.t.Add(ProbeWindow + LateObservationGrace)
	if err := s.ObserveSession(ctx, sid, dnsObservation("192.0.2.53")); !errors.Is(err, ErrSessionClosed) {
		t.Errorf("a session observation after the visit: %v", err)
	}
	if err := s.ObserveSession(ctx, NewID("s"), dnsObservation("192.0.2.53")); !errors.Is(err, ErrSessionClosed) {
		t.Errorf("an observation for an unknown session: %v", err)
	}
}

// Observation data nests at most MaxObservationDepth levels.
func TestObservationDepth(t *testing.T) {
	ctx := context.Background()
	s := New(NewMemoryBackend(nil), NewMemoryBlobs(), Options{})
	_ = s.OpenConn(ctx, Conn{ID: "c_depth_00001", Transport: "tcp"})
	nest := func(n int) json.RawMessage {
		return json.RawMessage(strings.Repeat(`{"a":`, n) + "1" + strings.Repeat("}", n))
	}
	if err := s.ObserveConn(ctx, "c_depth_00001", Observation{Kind: ObservationRTT, Data: nest(MaxObservationDepth)}); err != nil {
		t.Errorf("%d levels: %v", MaxObservationDepth, err)
	}
	if err := s.ObserveConn(ctx, "c_depth_00001", Observation{Kind: ObservationRTT, Data: nest(MaxObservationDepth + 1)}); err == nil {
		t.Errorf("%d levels were stored", MaxObservationDepth+1)
	}
}

// failingAppend fails appends to observation lists while fail is set, cancelling the caller's
// context first, as a deadline that runs out mid-call does.
type failingAppend struct {
	Backend
	fail   bool
	cancel context.CancelFunc
}

func (b *failingAppend) Append(ctx context.Context, key string, ttl time.Duration, values ...[]byte) error {
	if b.fail && strings.HasSuffix(key, ":obs") {
		b.cancel()
		return errors.New("test: the append failed")
	}
	return b.Backend.Append(ctx, key, ttl, values...)
}

// An observation that the store failed to append is not counted: its nonce holds no evidence,
// and a payload may still use it after its window (review finding server-store-bundle-r3-2).
func TestFailedObservationIsNotCounted(t *testing.T) {
	ctx := context.Background()
	clk := &clock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
	fb := &failingAppend{Backend: NewMemoryBackend(clk.Now)}
	s := New(fb, NewMemoryBlobs(), Options{Now: clk.Now})
	sid := NewID("s")
	if _, _, err := s.StartSession(ctx, sid); err != nil {
		t.Fatal(err)
	}
	nonce, _ := s.IssueNonce(ctx, sid)
	octx, cancel := context.WithCancel(ctx)
	fb.fail, fb.cancel = true, cancel
	if err := s.ObserveNonce(octx, nonce, dnsObservation("192.0.2.53")); err == nil {
		t.Fatal("the failed append was not reported")
	}
	fb.fail = false
	if observed, err := s.observed(ctx, nonce); observed || err != nil {
		t.Errorf("the nonce counts as observed: %v, %v", observed, err)
	}
	clk.t = clk.t.Add(ProbeWindow + LateObservationGrace + time.Second)
	if c, err := s.ClaimPayload(ctx, sid, "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b", nonce, true); err != nil || c != Claimed {
		t.Errorf("a payload after the window = %v, %v", c, err)
	}
}

// An observation received after the probe window, while ProbeNonce still admits its nonce for the
// grace, is refused with its own error, which a probe gate classes as a closed nonce (review
// finding server-store-bundle-r3-3).
func TestLateObservationHasItsOwnError(t *testing.T) {
	ctx := context.Background()
	clk := &clock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
	s := New(NewMemoryBackend(clk.Now), NewMemoryBlobs(), Options{Now: clk.Now})
	sid := NewID("s")
	if _, _, err := s.StartSession(ctx, sid); err != nil {
		t.Fatal(err)
	}
	issued := clk.t
	nonce, _ := s.IssueNonce(ctx, sid)
	clk.t = issued.Add(ProbeWindow + 5*time.Second)
	if _, ok, err := s.ProbeNonce(ctx, nonce); !ok || err != nil {
		t.Fatalf("ProbeNonce in the grace = %v, %v", ok, err)
	}
	err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53"))
	if !errors.Is(err, ErrObservationLate) || !errors.Is(err, ErrNonceClosed) {
		t.Errorf("an observation received after the window: %v", err)
	}
	queued := dnsObservation("192.0.2.53")
	queued.At = issued.Add(ProbeWindow - time.Second) // received in the window, recorded late
	if err := s.ObserveNonce(ctx, nonce, queued); err != nil {
		t.Errorf("an observation received in the window: %v", err)
	}
}

// listHook runs hook once, right before the first ListRange of key.
type listHook struct {
	Backend
	key  string
	hook func()
}

func (b *listHook) ListRange(ctx context.Context, key string, start, count int) ([][]byte, int, error) {
	if key == b.key && b.hook != nil {
		hook := b.hook
		b.hook = nil
		hook()
	}
	return b.Backend.ListRange(ctx, key, start, count)
}

// A page of the feed never passes over an item that another process numbers while the page is
// read: here an item lands in the list of a day the reader has read already, and one with a later
// number in the next day's list, between the two reads (the race behind a failing
// TestFeedSharedByProcesses).
func TestFeedPageEndsAtTheCountReadFirst(t *testing.T) {
	ctx := context.Background()
	clk := &clock{t: time.Date(2026, 12, 2, 23, 59, 50, 0, time.UTC)}
	shared := NewMemoryBackend(clk.Now)
	a := New(shared, NewMemoryBlobs(), Options{Now: clk.Now})
	b := New(shared, NewMemoryBlobs(), Options{Now: func() time.Time { return clk.Now().Add(20 * time.Second) }})
	hooked := &listHook{Backend: shared, key: feedKey(feedDay(clk.Now()).AddDate(0, 0, 1))}
	reader := New(hooked, NewMemoryBlobs(), Options{Now: clk.Now})
	if err := a.AppendFeed(ctx, FeedItem{SID: "s_1", Type: FeedDeleted}); err != nil {
		t.Fatal(err)
	}
	hooked.hook = func() {
		_ = a.AppendFeed(ctx, FeedItem{SID: "s_2", Type: FeedDeleted}) // today's list, read already
		_ = b.AppendFeed(ctx, FeedItem{SID: "s_3", Type: FeedDeleted}) // tomorrow's, not read yet
	}
	seen := map[int64]bool{}
	cursor := ""
	for range 3 {
		items, next, err := reader.Feed(ctx, cursor, 10)
		if err != nil {
			t.Fatal(err)
		}
		for _, it := range items {
			seen[it.Seq] = true
		}
		cursor = next
	}
	for seq := int64(1); seq <= 3; seq++ {
		if !seen[seq] {
			t.Errorf("item %d was never delivered", seq)
		}
	}
}

// The first observation of a kind that a budget refuses files its session for one reseal, so the
// bundle's dropped counts follow; later ones of the kind wait for the next reseal.
func TestFirstDropFilesAReseal(t *testing.T) {
	ctx := context.Background()
	clk := &clock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
	s := New(NewMemoryBackend(clk.Now), NewMemoryBlobs(), Options{Now: clk.Now})
	sid := NewID("s")
	if _, _, err := s.StartSession(ctx, sid); err != nil {
		t.Fatal(err)
	}
	sweep := func() int {
		t.Helper()
		clk.t = clk.t.Add(2 * time.Minute)
		n, err := s.SweepReseals(ctx, func(context.Context, string) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	drop := func() {
		t.Helper()
		if err := s.ObserveSession(ctx, sid, sizedObservation(MaxObservationBytes+1)); !errors.Is(err, ErrSessionFull) {
			t.Fatal(err)
		}
	}
	drop()
	if n := sweep(); n != 1 {
		t.Errorf("after the first drop, %d sessions resealed", n)
	}
	drop()
	if n := sweep(); n != 0 {
		t.Errorf("after a later drop, %d sessions resealed", n)
	}
	if d, err := s.DroppedObservations(ctx, sid); err != nil || d[ObservationDNS] != 2 {
		t.Errorf("dropped = %v, %v", d, err)
	}
}

// A connection lives until the last session that it serves is deleted, listed or not
// (contracts-bundle-r4-3).
func TestConnectionOutlivesItsListedSessions(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		const id = "c_keepalive_2"
		if err := s.OpenConn(ctx, Conn{ID: id, Transport: "tcp"}); err != nil {
			t.Fatal(err)
		}
		sid := func(i int) string { return fmt.Sprintf("s_page_%06d", i) }
		const last = MaxConnSessions + 1
		for i := range last + 1 {
			startSessions(t, s, sid(i))
			if err := s.BindConn(ctx, id, sid(i)); err != nil {
				t.Fatal(err)
			}
		}
		for i := range last {
			if err := s.DeleteSession(ctx, sid(i)); err != nil {
				t.Fatal(err)
			}
			if conns, err := s.SessionConns(ctx, sid(last)); err != nil || len(conns) != 1 {
				t.Fatalf("after %d deletions the last session has %d connections, %v", i+1, len(conns), err)
			}
		}
		if err := s.DeleteSession(ctx, sid(last)); err != nil {
			t.Fatal(err)
		}
		if _, ok, err := s.ConnRecord(ctx, id); ok || err != nil {
			t.Errorf("the connection outlived every session: %v %v", ok, err)
		}
		for _, suffix := range append([]string{":bound"}, connSuffixes...) {
			if _, ok, err := s.b.Get(ctx, connKey(id, suffix)); ok || (err != nil && !errors.Is(err, ErrWrongType)) {
				t.Errorf("key %q is left: %v", suffix, err)
			}
		}
		if n, err := s.b.CountMembers(ctx, connKey(id, ":refs")); n != 0 || err != nil {
			t.Errorf("%d references are left, %v", n, err)
		}
	})
}

// A full session has one replacement: whoever records one first wins, until it is deleted.
func TestReplaceSession(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		for _, sid := range []string{"s_full", "s_a", "s_b"} {
			if _, _, err := s.StartSession(ctx, sid); err != nil {
				t.Fatal(err)
			}
		}
		if next, live, err := s.Replacement(ctx, "s_full"); next != "" || live || err != nil {
			t.Errorf("before: %q %v %v", next, live, err)
		}
		for i, step := range []struct{ next, want string }{{"s_a", "s_a"}, {"s_b", "s_a"}, {"s_a", "s_a"}} {
			if got, err := s.ReplaceSession(ctx, "s_full", step.next); got != step.want || err != nil {
				t.Errorf("step %d: %q %v", i, got, err)
			}
		}
		if err := s.DeleteSession(ctx, "s_a"); err != nil {
			t.Fatal(err)
		}
		if got, err := s.ReplaceSession(ctx, "s_full", "s_b"); got != "s_b" || err != nil {
			t.Errorf("after the first was deleted: %q %v", got, err)
		}
		if err := s.DeleteSession(ctx, "s_full"); err != nil {
			t.Fatal(err)
		}
		if next, _, err := s.Replacement(ctx, "s_full"); next != "" || err != nil {
			t.Errorf("the record outlived its session: %q %v", next, err)
		}
	})
}

// A session may have several tokens. Each names it, and deleting the session deletes them all.
func TestSessionTokens(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		var tokens []string
		for range 2 {
			token, err := s.IssueToken(ctx, "s_tabs")
			if err != nil {
				t.Fatal(err)
			}
			tokens = append(tokens, token)
		}
		for _, token := range tokens {
			if sid, ok, err := s.TokenSession(ctx, token); sid != "s_tabs" || !ok || err != nil {
				t.Errorf("token: %q %v %v", sid, ok, err)
			}
		}
		if err := s.DeleteSession(ctx, "s_tabs"); err != nil {
			t.Fatal(err)
		}
		for _, token := range tokens {
			if sid, ok, _ := s.TokenSession(ctx, token); ok {
				t.Errorf("a token outlived its session %q", sid)
			}
		}
	})
}
