package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

// stepHook runs hook once, after the given operation of a backend (1 is the first one).
type stepHook struct {
	Backend
	at, n int
	hook  func()
}

func (b *stepHook) step() {
	if b.n++; b.n == b.at {
		b.hook()
	}
}

func (b *stepHook) Get(ctx context.Context, key string) ([]byte, bool, error) {
	defer b.step()
	return b.Backend.Get(ctx, key)
}

func (b *stepHook) Set(ctx context.Context, key string, value []byte, ttl time.Duration) error {
	defer b.step()
	return b.Backend.Set(ctx, key, value, ttl)
}

func (b *stepHook) Del(ctx context.Context, keys ...string) error {
	defer b.step()
	return b.Backend.Del(ctx, keys...)
}

func (b *stepHook) AddMembers(ctx context.Context, key string, ttl time.Duration, members ...string) error {
	defer b.step()
	return b.Backend.AddMembers(ctx, key, ttl, members...)
}

func (b *stepHook) RemoveMembers(ctx context.Context, key string, members ...string) error {
	defer b.step()
	return b.Backend.RemoveMembers(ctx, key, members...)
}

func (b *stepHook) HasMember(ctx context.Context, key, member string) (bool, error) {
	defer b.step()
	return b.Backend.HasMember(ctx, key, member)
}

func (b *stepHook) CountMembers(ctx context.Context, key string) (int, error) {
	defer b.step()
	return b.Backend.CountMembers(ctx, key)
}

// A session that binds a connection while the connection's last session is deleted either has the
// connection or has none, whatever step of one the other falls into: it never lists a connection
// that is gone, which would make it unsealable for good (server-store-bundle-r4-3).
func TestBindConnWhileItsLastSessionGoes(t *testing.T) {
	ctx := context.Background()
	const conn, old, joining = "c_1", "s_old", "s_new"
	run := func(t *testing.T, at int, again bool, first, second func(*Store) error) (bound, hooked bool) {
		clk := &clock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
		steps := &stepHook{Backend: NewMemoryBackend(clk.Now)}
		s := New(steps, NewMemoryBlobs(), Options{Now: clk.Now})
		for _, sid := range []string{old, joining} {
			if _, _, err := s.StartSession(ctx, sid); err != nil {
				t.Fatal(err)
			}
		}
		if err := s.OpenConn(ctx, Conn{ID: conn, Transport: "tcp"}); err != nil {
			t.Fatal(err)
		}
		if err := s.BindConn(ctx, conn, old); err != nil {
			t.Fatal(err)
		}
		if again { // the joining session has the connection already
			if err := s.BindConn(ctx, conn, joining); err != nil {
				t.Fatal(err)
			}
		}
		plain := New(steps.Backend, s.blobs, s.opt)
		steps.n, steps.at = 0, at
		steps.hook = func() {
			hooked = true
			if err := second(plain); err != nil && !errors.Is(err, ErrConnGone) {
				t.Errorf("step %d: %v", at, err)
			}
		}
		if err := first(s); err != nil && !errors.Is(err, ErrConnGone) {
			t.Errorf("step %d: %v", at, err)
		}
		if _, ok, _ := plain.Session(ctx, old); hooked && ok {
			t.Errorf("step %d: the old session is left", at)
		}
		conns, err := plain.SessionConns(ctx, joining)
		if err != nil {
			t.Errorf("step %d: %v", at, err)
		}
		if again && hooked && len(conns) != 1 {
			t.Errorf("step %d: the joining session lost its connection", at)
		}
		if n, _ := plain.b.CountMembers(ctx, connKey(conn, ":refs")); hooked && n != len(conns) {
			t.Errorf("step %d: %d sessions are counted, %d have the connection", at, n, len(conns))
		}
		return len(conns) == 1, hooked
	}
	remove := func(s *Store) error { return s.DeleteSession(ctx, old) }
	bind := func(s *Store) error { return s.BindConn(ctx, conn, joining) }
	for name, order := range map[string][2]func(*Store) error{
		"a deletion during the binding": {bind, remove},
		"a binding during the deletion": {remove, bind},
	} {
		for _, again := range []bool{false, true} {
			t.Run(name, func(t *testing.T) {
				outcomes := map[bool]int{}
				for at := 1; ; at++ {
					bound, hooked := run(t, at, again, order[0], order[1])
					if !hooked {
						break // past the last step
					}
					outcomes[bound]++
				}
				if outcomes[true] == 0 || (!again && outcomes[false] == 0) {
					t.Errorf("the steps gave only %v", outcomes)
				}
			})
		}
	}
}

// What the dropped counts of a session and a connection hold: every observation that a budget
// refused while its nonce was open, and none that came for a closed nonce. Bundles name closed
// nonces, so counting those would let whoever holds one take a verdict away.
func TestWhatDroppedCountsHold(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		session := func() (sid, nonce string) {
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
		dropped := func(sid string, want int64) {
			t.Helper()
			got, err := s.DroppedObservations(ctx, sid)
			if err != nil || got[ObservationDNS] != want {
				t.Errorf("dropped = %v, %v; want %d", got, err, want)
			}
		}
		refuse := func(nonce string, want error) {
			t.Helper()
			if err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")); !errors.Is(err, want) {
				t.Errorf("observation: %v, want %v", err, want)
			}
		}
		spend := func(key string, n int64) {
			t.Helper()
			if _, err := s.b.IncrBy(ctx, key, n, time.Hour); err != nil {
				t.Fatal(err)
			}
		}

		// Counted: the nonce's own budget, the session's, and a series'.
		sid, nonce := session()
		spend(nonceKey(nonce, ":obscount"), MaxNonceObservations)
		refuse(nonce, ErrNonceFull)
		dropped(sid, 1)
		sid, nonce = session()
		spend(nonceKey(nonce, ":obsbytes"), MaxNonceObservationBytes)
		refuse(nonce, ErrNonceFull)
		dropped(sid, 1)
		sid, nonce = session()
		spend(sessKey(sid, ":obscount"), MaxSessionObservations)
		refuse(nonce, ErrSessionFull)
		dropped(sid, 1)
		sid, nonce = session()
		spend(sessKey(sid, ":obsbytes"), MaxSessionObservationBytes)
		refuse(nonce, ErrSessionFull)
		refuse(nonce, ErrSessionFull)
		dropped(sid, 2)
		sid, nonce = session()
		for i, resolver := range []string{"192.0.2.0/24", "198.51.100.0/24"} {
			err := s.ObserveNonceSeries(ctx, nonce, seriesQuery("192.0.2.53"), "dns", resolver, 1)
			if (i == 0) != (err == nil) {
				t.Errorf("series observation %d: %v", i, err)
			}
		}
		dropped(sid, 1)

		// Counted by the connection that refused them.
		if err := s.OpenConn(ctx, Conn{ID: "c_full", Transport: "tcp"}); err != nil {
			t.Fatal(err)
		}
		spend(connKey("c_full", ":obscount"), MaxConnObservations)
		if err := s.ObserveConn(ctx, "c_full", dnsObservation("192.0.2.53")); !errors.Is(err, ErrConnFull) {
			t.Errorf("connection observation: %v", err)
		}
		if rec, _, err := s.ConnRecord(ctx, "c_full"); err != nil || rec.Dropped != 1 || rec.DroppedObservations[ObservationDNS] != 1 {
			t.Errorf("connection: %d dropped, %v, %v", rec.Dropped, rec.DroppedObservations, err)
		}
		if err := s.BindConn(ctx, "c_full", sid); err != nil {
			t.Fatal(err)
		}
		if err := s.DeleteSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		if _, ok, _ := s.b.Get(ctx, connKey("c_full", ":dropped:"+ObservationDNS)); ok {
			t.Error("a deleted connection left its dropped count")
		}

		// Not counted: a nonce that a payload used, one whose window is over, one that the server
		// closed, an unknown and an expired one, although their budgets are spent as well.
		sid, used := session()
		if c, err := s.ClaimPayload(ctx, sid, "p_1", used, true); err != nil || c != Claimed {
			t.Fatalf("claim: %v %v", c, err)
		}
		advance(time.Second)
		spend(nonceKey(used, ":obscount"), MaxNonceObservations)
		refuse(used, ErrNonceClosed)
		dropped(sid, 0)
		sid, over := session()
		closedSID, closed := session()
		if err := s.ObserveNonce(ctx, closed, dnsObservation("192.0.2.53")); err != nil {
			t.Fatal(err)
		}
		spend(nonceKey(over, ":obscount"), MaxNonceObservations)
		spend(nonceKey(closed, ":obscount"), MaxNonceObservations)
		advance(ProbeWindow)
		refuse(over, ErrNonceClosed) // late, while the grace still runs
		advance(LateObservationGrace)
		refuse(over, ErrNonceClosed)
		if st, _, err := s.SettleNonce(ctx, closed); err != nil || !st.Closed {
			t.Fatalf("the nonce is not closed: %+v %v", st, err)
		}
		refuse(closed, ErrNonceClosed)
		refuse("n_never_issued", ErrNonceClosed)
		dropped(sid, 0)
		dropped(closedSID, 0)
		advance(25 * time.Hour)
		refuse(over, ErrNonceClosed)
		dropped(sid, 0)
	})
}

// HasMember and BlobOutcome look one value up.
func TestBlobOutcome(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		sid, a, b := NewID("s"), Digest([]byte("a")), Digest([]byte("b"))
		outcome := func(d string, received, rejected bool) {
			t.Helper()
			if r, x, err := s.BlobOutcome(ctx, sid, d); r != received || x != rejected || err != nil {
				t.Errorf("received %v, rejected %v, %v", r, x, err)
			}
		}
		outcome(a, false, false)
		for _, d := range []string{a, b} {
			if err := s.MarkBlobRejected(ctx, sid, d); err != nil {
				t.Fatal(err)
			}
		}
		if err := s.MarkBlobsReceived(ctx, sid, a); err != nil {
			t.Fatal(err)
		}
		outcome(a, true, false) // an upload that came after a refused one
		outcome(b, false, true)
		if err := s.b.Set(ctx, "text", []byte("x"), 0); err != nil {
			t.Fatal(err)
		}
		if _, err := s.b.HasMember(ctx, "text", "x"); !errors.Is(err, ErrWrongType) {
			t.Errorf("HasMember on a text = %v", err)
		}
	})
}
