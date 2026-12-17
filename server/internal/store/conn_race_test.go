package store

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"
	"time"
)

// stepHook calls hook after each operation of a backend with the operation's number, from 1. An
// error that hook returns is the operation's.
type stepHook struct {
	Backend
	n    int
	hook func(n int) error
	// down makes every further call fail without an effect.
	down func() bool
	// failed is the operation that hook failed last, as "Get nunchi:…".
	failed string
}

func (b *stepHook) out() bool { return b.down != nil && b.down() }

// step counts an operation, named by what it is and the key it is on, and fails it as hook says.
func (b *stepHook) step(op string, err error) error {
	b.n++
	if herr := b.hook(b.n); herr != nil {
		b.failed = op
		return herr
	}
	return err
}

func (b *stepHook) Get(ctx context.Context, key string) ([]byte, bool, error) {
	if b.out() {
		return nil, false, errStep
	}
	v, ok, err := b.Backend.Get(ctx, key)
	return v, ok, b.step("Get "+key, err)
}

func (b *stepHook) Set(ctx context.Context, key string, value []byte, ttl time.Duration) error {
	if b.out() {
		return errStep
	}
	return b.step("Set "+key, b.Backend.Set(ctx, key, value, ttl))
}

func (b *stepHook) SetNX(ctx context.Context, key string, value []byte, ttl time.Duration) (bool, error) {
	if b.out() {
		return false, errStep
	}
	ok, err := b.Backend.SetNX(ctx, key, value, ttl)
	return ok, b.step("SetNX "+key, err)
}

func (b *stepHook) Del(ctx context.Context, keys ...string) error {
	if b.out() {
		return errStep
	}
	return b.step("Del "+strings.Join(keys, " "), b.Backend.Del(ctx, keys...))
}

func (b *stepHook) IncrBy(ctx context.Context, key string, n int64, ttl time.Duration) (int64, error) {
	if b.out() {
		return 0, errStep
	}
	v, err := b.Backend.IncrBy(ctx, key, n, ttl)
	return v, b.step("IncrBy "+key, err)
}

func (b *stepHook) List(ctx context.Context, key string) ([][]byte, error) {
	if b.out() {
		return nil, errStep
	}
	v, err := b.Backend.List(ctx, key)
	return v, b.step("List "+key, err)
}

func (b *stepHook) AddMembers(ctx context.Context, key string, ttl time.Duration, members ...string) error {
	if b.out() {
		return errStep
	}
	return b.step("AddMembers "+key, b.Backend.AddMembers(ctx, key, ttl, members...))
}

func (b *stepHook) Members(ctx context.Context, key string) ([]string, error) {
	if b.out() {
		return nil, errStep
	}
	v, err := b.Backend.Members(ctx, key)
	return v, b.step("Members "+key, err)
}

func (b *stepHook) RemoveMembers(ctx context.Context, key string, members ...string) error {
	if b.out() {
		return errStep
	}
	return b.step("RemoveMembers "+key, b.Backend.RemoveMembers(ctx, key, members...))
}

func (b *stepHook) AddMemberIf(ctx context.Context, guard, set, member string, ttl time.Duration) (bool, error) {
	if b.out() {
		return false, errStep
	}
	ok, err := b.Backend.AddMemberIf(ctx, guard, set, member, ttl)
	return ok, b.step("AddMemberIf "+set, err)
}

func (b *stepHook) RemoveLastMember(ctx context.Context, set, member string, keys ...string) (bool, error) {
	if b.out() {
		return false, errStep
	}
	ok, err := b.Backend.RemoveLastMember(ctx, set, member, keys...)
	return ok, b.step("RemoveLastMember "+set, err)
}

func (b *stepHook) Expire(ctx context.Context, key string, ttl time.Duration) error {
	if b.out() {
		return errStep
	}
	return b.step("Expire "+key, b.Backend.Expire(ctx, key, ttl))
}

func (b *stepHook) Incr(ctx context.Context, key string, ttl time.Duration) (int64, error) {
	if b.out() {
		return 0, errStep
	}
	v, err := b.Backend.Incr(ctx, key, ttl)
	return v, b.step("Incr "+key, err)
}

func (b *stepHook) Rename(ctx context.Context, from, to string) (bool, error) {
	if b.out() {
		return false, errStep
	}
	ok, err := b.Backend.Rename(ctx, from, to)
	return ok, b.step("Rename "+from, err)
}

func (b *stepHook) MoveMember(ctx context.Context, from, to, member string, ttl time.Duration) (bool, error) {
	if b.out() {
		return false, errStep
	}
	ok, err := b.Backend.MoveMember(ctx, from, to, member, ttl)
	return ok, b.step("MoveMember "+from, err)
}

func (b *stepHook) DelFields(ctx context.Context, key string, fields ...string) error {
	if b.out() {
		return errStep
	}
	return b.step("DelFields "+key, b.Backend.DelFields(ctx, key, fields...))
}

func (b *stepHook) IncrAppendAt(ctx context.Context, counter, list string, ttl time.Duration, item []byte, at int) (int64, error) {
	if b.out() {
		return 0, errStep
	}
	v, err := b.Backend.IncrAppendAt(ctx, counter, list, ttl, item, at)
	return v, b.step("IncrAppendAt "+counter, err)
}

// steppedStore is a store whose backend calls hook after each step, and a plain one over the same
// state.
func steppedStore(hook func(n int) error) (stepped, plain *Store, steps *stepHook, mem *MemoryBackend) {
	clk := &clock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
	mem = NewMemoryBackend(clk.Now)
	steps = &stepHook{Backend: mem, hook: hook}
	opt := Options{Now: clk.Now}
	blobs := NewMemoryBlobs()
	return New(steps, blobs, opt), New(mem, blobs, opt), steps, mem
}

// keysOf returns the keys of a backend that hold one of the names.
func keysOf(mem *MemoryBackend, names ...string) []string {
	mem.mu.Lock()
	defer mem.mu.Unlock()
	var out []string
	for _, key := range slices.Sorted(maps.Keys(mem.m)) {
		if slices.ContainsFunc(names, func(name string) bool { return strings.Contains(key, name) }) {
			out = append(out, key)
		}
	}
	return out
}

func startSessions(t *testing.T, s *Store, sids ...string) {
	t.Helper()
	for _, sid := range sids {
		if _, _, err := s.StartSession(context.Background(), sid); err != nil {
			t.Fatal(err)
		}
	}
}

var errStep = errors.New("test: the backend failed")

// Whatever step of binding a connection or deleting one of its sessions the other falls into,
// and for whichever of its sessions, a session that still lives either has the connection or has
// none, never one that is gone; and nothing of the connection outlives its last session
// (server-store-bundle-r4-3, r5-2, r5-3).
func TestBindConnWhileSessionsGo(t *testing.T) {
	ctx := context.Background()
	const conn, old, joining = "c_1", "s_old", "s_new"
	remove := func(sid string) func(*Store) error {
		return func(s *Store) error { return s.deleteWhole(ctx, sid) }
	}
	bind := func(s *Store) error { return s.BindConn(ctx, conn, joining) }
	for _, tc := range []struct {
		name          string
		first, second func(*Store) error
		gone          string // the session that is deleted
		again         bool   // the joining session has the connection already
		alone         bool   // the other session does not
	}{
		{"the last session goes during the binding", bind, remove(old), old, false, false},
		{"a session binds while the last one goes", remove(old), bind, old, false, false},
		{"another session goes during a repeated binding", bind, remove(old), old, true, false},
		{"a session binds again while another goes", remove(old), bind, old, true, false},
		{"the binding session goes meanwhile", bind, remove(joining), joining, false, false},
		{"a session binds while it goes", remove(joining), bind, joining, false, false},
		{"the session goes during a repeated binding", bind, remove(joining), joining, true, false},
		{"a session binds again while it goes", remove(joining), bind, joining, true, false},
		{"the only session goes during the binding", bind, remove(joining), joining, false, true},
		{"the only session binds while it goes", remove(joining), bind, joining, false, true},
		{"the only session goes during a repeated binding", bind, remove(joining), joining, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bound, unbound := 0, 0
			for at := 1; ; at++ {
				hooked := false
				var plain *Store
				allowed := func(err error) {
					if err != nil && !errors.Is(err, ErrConnGone) && !errors.Is(err, ErrSessionClosed) {
						t.Errorf("step %d: %v", at, err)
					}
				}
				s, p, steps, mem := steppedStore(func(n int) error {
					if n == at {
						hooked = true
						allowed(tc.second(plain))
					}
					return nil
				})
				plain = p
				startSessions(t, plain, old, joining)
				if err := plain.OpenConn(ctx, Conn{ID: conn, Transport: "tcp"}); err != nil {
					t.Fatal(err)
				}
				if !tc.alone {
					if err := plain.BindConn(ctx, conn, old); err != nil {
						t.Fatal(err)
					}
				}
				if tc.again {
					if err := plain.BindConn(ctx, conn, joining); err != nil {
						t.Fatal(err)
					}
				}
				steps.n = 0
				allowed(tc.first(s))
				if !hooked {
					break // past the last step
				}
				if conns, err := plain.SessionConns(ctx, joining); err != nil {
					t.Errorf("step %d: %v", at, err)
				} else if len(conns) == 1 {
					bound++
				} else {
					unbound++
				}
				if keys := keysOf(mem, tc.gone); len(keys) > 0 && !(len(keys) == 1 && tc.gone == joining && keys[0] == liveBundlesKey) {
					t.Errorf("step %d: the deleted session left %v", at, keys)
				}
				for _, sid := range []string{old, joining} {
					if err := plain.deleteWhole(ctx, sid); err != nil {
						t.Fatal(err)
					}
				}
				if keys := keysOf(mem, conn); len(keys) > 0 && !(tc.alone && slices.Equal(keys, []string{connKey(conn, "")})) {
					// A connection that no session joined keeps its record alone, for ConnTTL.
					t.Errorf("step %d: the connection left %v", at, keys)
				}
			}
			switch {
			case tc.gone == joining && bound > 0, tc.gone == old && (bound == 0 || tc.again && unbound > 0):
				t.Errorf("the joining session had the connection %d times, and none %d times", bound, unbound)
			}
		})
	}
}

// A binding that fails at any step leaves nothing behind once its session is deleted, and takes
// the connection from no other session.
func TestFailedBindConnIsCleanedUp(t *testing.T) {
	ctx := context.Background()
	const conn, other, joining = "c_1", "s_other", "s_new"
	for at := 1; ; at++ {
		failed := false
		s, plain, steps, mem := steppedStore(func(n int) error {
			if n == at {
				failed = true
				return errStep
			}
			return nil
		})
		startSessions(t, plain, other, joining)
		if err := plain.OpenConn(ctx, Conn{ID: conn, Transport: "tcp"}); err != nil {
			t.Fatal(err)
		}
		if err := plain.BindConn(ctx, conn, other); err != nil {
			t.Fatal(err)
		}
		steps.n = 0
		if err := s.BindConn(ctx, conn, joining); failed && !errors.Is(err, errStep) {
			t.Errorf("step %d: %v", at, err)
		}
		if !failed {
			if at < 10 {
				t.Errorf("only %d steps", at)
			}
			return
		}
		if err := plain.deleteWhole(ctx, joining); err != nil {
			t.Fatal(err)
		}
		if conns, err := plain.SessionConns(ctx, other); err != nil || len(conns) != 1 || slices.Contains(conns[0].Sessions, joining) {
			t.Errorf("step %d: the other session has %+v, %v", at, conns, err)
		}
		if err := plain.deleteWhole(ctx, other); err != nil {
			t.Fatal(err)
		}
		if keys := keysOf(mem, conn, joining); len(keys) > 0 {
			t.Errorf("step %d: left %v", at, keys)
		}
	}
}

// A deletion that fails at any step says so and can be repeated until nothing is left: what finds
// the session again goes last (server-store-bundle-r5-1).
func TestFailedDeletionIsRepeated(t *testing.T) {
	ctx := context.Background()
	optional := 0 // the steps that may fail, of a session that never opted in: two
	for at := 1; ; at++ {
		failed := false
		s, plain, steps, mem := steppedStore(func(n int) error {
			if n == at {
				failed = true
				return errStep
			}
			return nil
		})
		sid, conn := NewID("s"), NewID("c")
		startSessions(t, plain, sid)
		token, err := plain.IssueToken(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		nonce, err := plain.IssueNonce(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		for i := range 3 {
			if err := plain.ObserveNonceSeries(ctx, nonce, seriesQuery("192.0.2.53"), "dns", fmt.Sprintf("192.0.%d.0/24", i), 8); err != nil {
				t.Fatal(err)
			}
		}
		if err := plain.OpenConn(ctx, Conn{ID: conn, Transport: "tcp"}); err != nil {
			t.Fatal(err)
		}
		if err := plain.BindConn(ctx, conn, sid); err != nil {
			t.Fatal(err)
		}
		if err := plain.ScheduleRetention(ctx, sid, plain.now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		if err := plain.UnfileRetention(ctx, plain.now().Add(time.Hour).Truncate(time.Hour), sid); err != nil {
			t.Fatal(err)
		}
		steps.n = 0
		err = s.deleteWhole(ctx, sid)
		if !failed {
			if err != nil || at < 10 {
				t.Errorf("a deletion without a failure, of %d steps: %v", at, err)
			}
			if optional != 2 {
				t.Errorf("%d steps that may fail, want 2", optional)
			}
			return
		}
		// The reading of the contribution state and the mark that the feed has nothing to be told save
		// an item and nothing more: the deletion goes on without them, and is whole. They are found by
		// their keys, whatever their place among the steps.
		if steps.failed == "Get "+sessKey(sid, ":contributes") || steps.failed == "Set "+sessKey(sid, deletingSuffix) {
			optional++
			if left := keysOf(mem, sid, nonce, conn); err != nil || len(left) > 0 {
				t.Errorf("step %d: the deletion answers %v, and %v are left", at, err, left)
			}
			continue
		}
		if at == 3 && err != nil || at != 3 && !errors.Is(err, errStep) { // the filing is not needed
			t.Errorf("step %d: the deletion answers %v", at, err)
		}
		if at < 3 { // it has not begun
			if _, ok, err := plain.Session(ctx, sid); !ok || err != nil {
				t.Errorf("step %d: the session is gone, %v", at, err)
			}
			continue
		}
		// An operation may have taken effect and still report a failure: the last one too, after
		// which nothing is left.
		left := keysOf(mem, sid, nonce, conn)
		whole := len(left) > 0 && !slices.Equal(left, []string{sessKey(sid, deletingSuffix)}) // more than its end is left to do
		if got, ok, _ := plain.TokenSession(ctx, token); ok != whole || ok && got != sid {
			t.Errorf("step %d: the visitor's cookie finds %q, %v, and %v are left", at, got, ok, left)
		}
		if due, err := plain.DueRetentions(ctx); err != nil || len(due) != 1 || !slices.Contains(due[0].SIDs, sid) {
			t.Errorf("step %d: the next sweep reads %v, %v", at, due, err)
		}
		// Nothing more is stored for it: no reseal can keep it for longer, and no connection, page
		// or visit joins it (server-store-bundle-r6-1).
		if marked, _ := plain.Deleting(ctx, sid); marked != (len(left) > 0) {
			t.Errorf("step %d: marked %v beside %v", at, marked, left)
		} else if marked {
			if _, ok, err := plain.Session(ctx, sid); ok || err != nil {
				t.Errorf("step %d: the session is still there, %v", at, err)
			}
			if _, _, err := plain.StartSession(ctx, sid); !errors.Is(err, ErrSessionClosed) {
				t.Errorf("step %d: start the session again: %v", at, err)
			}
			if err := plain.ScheduleRetention(ctx, sid, plain.now().Add(time.Hour)); !errors.Is(err, ErrSessionClosed) {
				t.Errorf("step %d: keep the session for longer: %v", at, err)
			}
			if err := plain.BindConn(ctx, conn, sid); !errors.Is(err, ErrSessionClosed) {
				t.Errorf("step %d: bind a connection: %v", at, err)
			}
		}
		if err := plain.deleteWhole(ctx, sid); err != nil {
			t.Errorf("step %d: again: %v", at, err)
		}
		if keys := keysOf(mem, sid, nonce, conn); len(keys) > 0 {
			t.Errorf("step %d: left %v", at, keys)
		}
	}
}

// A deletion that stops after any step, with its process or the backend, is finished by the next
// sweep: nothing is marked, or due, that no sweep finds (server-store-bundle-r7-1).
func TestStoppedDeletionIsSwept(t *testing.T) {
	ctx := context.Background()
	for after := 0; ; after++ {
		s, plain, steps, mem := steppedStore(func(int) error { return nil })
		sid := NewID("s")
		startSessions(t, plain, sid)
		if _, err := plain.IssueToken(ctx, sid); err != nil {
			t.Fatal(err)
		}
		nonce, err := plain.IssueNonce(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		until := plain.now().Add(30 * 24 * time.Hour) // its visitor contributed it
		if err := plain.ScheduleRetention(ctx, sid, until); err != nil {
			t.Fatal(err)
		}
		steps.n = 0
		steps.down = func() bool { return steps.n >= after }
		err = s.deleteWhole(ctx, sid)
		if err == nil {
			if after < 10 {
				t.Errorf("the deletion took %d steps", after)
			}
			if keys := keysOf(mem, sid, nonce); len(keys) > 0 {
				t.Errorf("the deletion left %v", keys)
			}
			return
		}
		marked, _ := plain.Deleting(ctx, sid)
		end, kept, _ := plain.RetainUntil(ctx, sid)
		for _, key := range keysOf(mem, sid, nonce) {
			if !kept && key != sessKey(sid, deletingSuffix) && key != sessKey(sid, ":tokens") {
				t.Fatalf("after %d steps: no retention record beside %s", after, key)
			}
		}
		if marked != (after >= 4) || kept && !end.Equal(until) {
			t.Errorf("after %d steps: kept until %v, marked %v", after, end, marked)
		} else if !marked { // not begun
			if _, ok, _ := plain.Session(ctx, sid); !ok {
				t.Errorf("after %d steps: the session is gone", after)
			}
			continue
		}
		buckets, err := plain.DueRetentions(ctx)
		if err != nil || len(buckets) != 1 || !slices.Contains(buckets[0].SIDs, sid) {
			t.Fatalf("after %d steps: the next sweep reads %v, %v", after, buckets, err)
		}
		if err := plain.deleteWhole(ctx, sid); err != nil {
			t.Error(err)
		}
		if keys := keysOf(mem, sid, nonce); len(keys) > 0 {
			t.Errorf("after %d steps: the sweep left %v", after, keys)
		}
	}
}

// A series observation beside the deletion of its session leaves nothing, whatever step of one
// the other falls into, even when another value has taken its place in the series before it
// (server-store-bundle-r4-4).
func TestSeriesObservationWhileItsSessionGoes(t *testing.T) {
	ctx := context.Background()
	for _, deletionFirst := range []bool{false, true} {
		for at := 1; ; at++ {
			hooked := false
			var sid, nonce string
			var plain *Store
			observe := func(s *Store, resolver string) error {
				return s.ObserveNonceSeries(ctx, nonce, seriesQuery("192.0.2.53"), "dns", resolver, 8)
			}
			s, p, steps, mem := steppedStore(func(n int) error {
				if n != at {
					return nil
				}
				hooked = true
				if deletionFirst {
					if err := observe(plain, "198.51.100.0/24"); err != nil && !errors.Is(err, ErrNonceClosed) {
						t.Errorf("step %d: %v", at, err)
					}
				} else if err := plain.deleteWhole(ctx, sid); err != nil {
					t.Errorf("step %d: %v", at, err)
				}
				return nil
			})
			plain = p
			sid = NewID("s")
			startSessions(t, plain, sid)
			var err error
			if nonce, err = plain.IssueNonce(ctx, sid); err != nil {
				t.Fatal(err)
			}
			if err := observe(plain, "192.0.2.0/24"); err != nil {
				t.Fatal(err)
			}
			steps.n = 0
			if deletionFirst {
				if err := s.deleteWhole(ctx, sid); err != nil {
					t.Errorf("step %d: %v", at, err)
				}
			} else if err := observe(s, "198.51.100.0/24"); err != nil && !errors.Is(err, ErrNonceClosed) {
				t.Errorf("step %d: %v", at, err)
			}
			if !hooked {
				break
			}
			if keys := keysOf(mem, nonce); len(keys) > 0 {
				t.Errorf("deletion first %v, step %d: left %v", deletionFirst, at, keys)
			}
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
		if err := s.deleteWhole(ctx, sid); err != nil {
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
