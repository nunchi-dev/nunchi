package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
)

var errFull = errors.New("OOM command not allowed when used memory > 'maxmemory'.")

// fullBackend refuses, while it is full, what Redis refuses when it has no memory left and may
// evict nothing: whatever could take more. Deletions and renames go through.
type fullBackend struct {
	Backend
	full   bool
	broken func(key string) bool // keys that cannot be deleted
	// unmarked has it refuse a deletion's mark.
	unmarked bool
}

func (b *fullBackend) Rename(ctx context.Context, from, to string) (bool, error) {
	if b.unmarked {
		return false, errStep
	}
	return b.Backend.Rename(ctx, from, to)
}

func (b *fullBackend) refuse() error {
	if b.full {
		return errFull
	}
	return nil
}

func (b *fullBackend) Set(ctx context.Context, key string, value []byte, ttl time.Duration) error {
	if err := b.refuse(); err != nil {
		return err
	}
	return b.Backend.Set(ctx, key, value, ttl)
}

func (b *fullBackend) SetNX(ctx context.Context, key string, value []byte, ttl time.Duration) (bool, error) {
	if err := b.refuse(); err != nil {
		return false, err
	}
	return b.Backend.SetNX(ctx, key, value, ttl)
}

func (b *fullBackend) Incr(ctx context.Context, key string, ttl time.Duration) (int64, error) {
	return b.IncrBy(ctx, key, 1, ttl)
}

func (b *fullBackend) IncrBy(ctx context.Context, key string, n int64, ttl time.Duration) (int64, error) {
	if err := b.refuse(); err != nil {
		return 0, err
	}
	return b.Backend.IncrBy(ctx, key, n, ttl)
}

func (b *fullBackend) Append(ctx context.Context, key string, ttl time.Duration, values ...[]byte) error {
	if err := b.refuse(); err != nil {
		return err
	}
	return b.Backend.Append(ctx, key, ttl, values...)
}

func (b *fullBackend) AddMembers(ctx context.Context, key string, ttl time.Duration, members ...string) error {
	if err := b.refuse(); err != nil {
		return err
	}
	return b.Backend.AddMembers(ctx, key, ttl, members...)
}

func (b *fullBackend) AddMemberIf(ctx context.Context, guard, set, member string, ttl time.Duration) (bool, error) {
	if err := b.refuse(); err != nil {
		return false, err
	}
	return b.Backend.AddMemberIf(ctx, guard, set, member, ttl)
}

func (b *fullBackend) SetFields(ctx context.Context, key string, ttl time.Duration, fields map[string][]byte) error {
	if err := b.refuse(); err != nil {
		return err
	}
	return b.Backend.SetFields(ctx, key, ttl, fields)
}

func (b *fullBackend) Del(ctx context.Context, keys ...string) error {
	if b.broken != nil && slices.ContainsFunc(keys, b.broken) {
		return errStep
	}
	return b.Backend.Del(ctx, keys...)
}

// fullStore is a store with a session whose visitor contributed it, which is full from then on.
func fullStore(t *testing.T) (s *Store, b *fullBackend, mem *MemoryBackend, sid, nonce, conn string) {
	t.Helper()
	ctx := context.Background()
	clk := &clock{t: time.Date(2026, 12, 2, 9, 30, 0, 0, time.UTC)}
	mem = NewMemoryBackend(clk.Now)
	b = &fullBackend{Backend: mem}
	s = New(b, NewMemoryBlobs(), Options{Now: clk.Now})
	sid, conn = NewID("s"), NewID("c")
	startSessions(t, s, sid)
	nonce, err := s.IssueNonce(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}
	_, terr := s.IssueToken(ctx, sid)
	for _, err := range []error{
		terr,
		s.ObserveNonceSeries(ctx, nonce, seriesQuery("192.0.2.53"), "dns", "192.0.2.0/24", 8),
		s.OpenConn(ctx, Conn{ID: conn, Transport: "tcp"}),
		s.BindConn(ctx, conn, sid),
		s.SetContribution(ctx, sid, true),
		s.SetSessionNotes(ctx, sid, map[string]string{"prefix": "192.0.2.0/24"}),
		s.ScheduleRetention(ctx, sid, s.now().Add(30*24*time.Hour)),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	b.full = true
	return s, b, mem, sid, nonce, conn
}

// A deletion is what gives a store its memory back, so it needs none.
func TestDeletionInAFullStore(t *testing.T) {
	ctx := context.Background()
	s, _, mem, sid, nonce, conn := fullStore(t)
	if err := s.deleteWhole(ctx, sid); err != nil {
		t.Fatal(err)
	}
	if left := keysOf(mem, sid, nonce, conn); len(left) != 0 {
		t.Errorf("left %v", left)
	}
}

// So does that of a session whose visitor never opted in, which the feed never named: the mark that
// says so takes memory, and the deletion goes on without it. The feed is then told all the same,
// which changes nothing for its readers.
func TestDeletionOfANeverContributedSessionInAFullStore(t *testing.T) {
	ctx := context.Background()
	s, b, mem, sid, nonce, conn := fullStore(t)
	b.full = false
	if err := s.ClearContribution(ctx, sid); err != nil {
		t.Fatal(err)
	}
	b.full = true
	if err := s.DeleteSession(ctx, sid); err != nil {
		t.Fatalf("the deletion answers %v", err)
	}
	if mark, _, _ := b.Get(ctx, sessKey(sid, deletingSuffix)); bytes.Equal(mark, deletionTold) {
		t.Error("the mark says the feed has nothing to be told, in a store that refuses it")
	}
	if err := s.TellDeletion(ctx, sid); err != nil {
		t.Errorf("the feed is told: %v", err)
	}
	if err := s.FinishDeletion(ctx, sid); err != nil {
		t.Fatal(err)
	}
	if left := keysOf(mem, sid, nonce, conn); len(left) != 0 {
		t.Errorf("left %v", left)
	}
}

// One that fails there is marked, and the next sweep reads it, although its retention ends in a
// month.
func TestFailedDeletionInAFullStore(t *testing.T) {
	ctx := context.Background()
	s, b, mem, sid, nonce, conn := fullStore(t)
	b.broken = func(key string) bool { return strings.Contains(key, nonce) }
	if err := s.deleteWhole(ctx, sid); !errors.Is(err, errStep) {
		t.Fatalf("the deletion answers %v", err)
	}
	if marked, err := s.Deleting(ctx, sid); !marked || err != nil {
		t.Errorf("marked %v, %v", marked, err)
	}
	if _, ok, err := s.Session(ctx, sid); ok || err != nil {
		t.Errorf("the session is still there: %v, %v", ok, err)
	}
	due, err := s.DueRetentions(ctx)
	if err != nil || len(due) != 1 || !slices.Contains(due[0].SIDs, sid) {
		t.Errorf("the next sweep reads %v, %v", due, err)
	}
	b.broken = nil
	if err := s.deleteWhole(ctx, sid); err != nil {
		t.Error(err)
	}
	if left := keysOf(mem, sid, nonce, conn); len(left) != 0 {
		t.Errorf("left %v", left)
	}
}

// One whose mark fails there has not begun: the session stays filed for the end of its retention.
func TestDeletionThatCannotBeMarked(t *testing.T) {
	ctx := context.Background()
	s, b, _, sid, _, _ := fullStore(t)
	b.unmarked = true
	if err := s.DeleteSession(ctx, sid); !errors.Is(err, errStep) {
		t.Fatalf("the deletion answers %v", err)
	}
	until, _, err := s.RetainUntil(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}
	for _, at := range []time.Time{s.now(), until} {
		filed, err := b.HasMember(ctx, retainBucket(at.Truncate(time.Hour)), sid)
		if err != nil || filed != at.Equal(until) {
			t.Errorf("filed for %v: %v, %v", at, filed, err)
		}
	}
	if _, ok, err := s.Session(ctx, sid); !ok || err != nil {
		t.Errorf("the session is gone, %v", err)
	}
}

// What tells when the state began is read in a store without memory, also the first time.
func TestStateEpochInAFullStore(t *testing.T) {
	ctx := context.Background()
	s, b, _, _, _, _ := fullStore(t)
	if _, err := s.StateEpoch(ctx); !errors.Is(err, errFull) {
		t.Errorf("a store that has none: %v", err)
	}
	b.full = false
	epoch, err := s.StateEpoch(ctx)
	if err != nil {
		t.Fatal(err)
	}
	b.full = true
	if again, err := s.StateEpoch(ctx); err != nil || !again.Equal(epoch) {
		t.Errorf("%v, %v; it was %v", again, err, epoch)
	}
}

// A payload's claim beside the deletion of its session leaves nothing, whatever step of one the
// other falls into.
func TestClaimWhileItsSessionGoes(t *testing.T) {
	ctx := context.Background()
	const payload = "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b"
	// The server closed the nonce before, or closes it now, or another request claims the payload.
	for _, late := range []string{"", "closed", "closing", "claimed"} {
		for _, deletionFirst := range []bool{false, true} {
			for at := 1; ; at++ {
				hooked := false
				var sid, nonce string
				var plain *Store
				claim := func(s *Store) {
					c, err := s.claimPayload(ctx, sid, payload, nonce, true, late != "closing")
					if err != nil && !errors.Is(err, ErrSessionClosed) || err == nil && c != Claimed && c != NonceUnknown && (c != InFlight || late != "claimed") {
						t.Errorf("step %d: %v, %v", at, c, err)
					}
					if c == Claimed { // the payload then finds no session to be stored in
						if err := plain.ReleasePayload(ctx, sid, payload); err != nil {
							t.Error(err)
						}
					}
				}
				s, p, steps, mem := steppedStore(func(n int) error {
					if n != at {
						return nil
					}
					hooked = true
					if deletionFirst {
						claim(plain)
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
				switch late {
				case "closed":
					err = mem.Set(ctx, nonceKey(nonce, ":use"), useRecord(sid, "", plain.now()), time.Hour)
				case "closing":
					if err = plain.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")); err == nil {
						err = mem.Set(ctx, nonceKey(nonce, ""), mustJSON(nonceRecord{SID: sid, IssuedAt: plain.now().Add(-time.Hour)}), time.Hour)
					}
				case "claimed":
					var c Claim
					if c, err = plain.ClaimPayloadFromHolder(ctx, sid, payload, nonce); c != Claimed {
						t.Error(c)
					}
				}
				if err != nil {
					t.Fatal(err)
				}
				steps.n = 0
				if deletionFirst {
					if err := s.deleteWhole(ctx, sid); err != nil {
						t.Errorf("step %d: %v", at, err)
					}
				} else {
					claim(s)
				}
				if !hooked {
					if at < 5 && late != "claimed" { // which needs no more than to see that
						t.Errorf("%q, deletion first %v: %d steps", late, deletionFirst, at)
					}
					break
				}
				if late == "claimed" { // the other request finds no session either
					if err := plain.ReleasePayload(ctx, sid, payload); err != nil {
						t.Error(err)
					}
				}
				if keys := keysOf(mem, nonce, sid); len(keys) > 0 {
					t.Errorf("%q, deletion first %v, step %d: left %v", late, deletionFirst, at, keys)
				}
			}
		}
	}
}

// requestBackend stops when the request that uses it goes away, as Redis's client does.
type requestBackend struct{ Backend }

func (b requestBackend) Get(ctx context.Context, key string) ([]byte, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	return b.Backend.Get(ctx, key)
}

func (b requestBackend) SetNX(ctx context.Context, key string, value []byte, ttl time.Duration) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	return b.Backend.SetNX(ctx, key, value, ttl)
}

func (b requestBackend) Del(ctx context.Context, keys ...string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return b.Backend.Del(ctx, keys...)
}

func (b requestBackend) Members(ctx context.Context, key string) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return b.Backend.Members(ctx, key)
}

func (b requestBackend) AddMembers(ctx context.Context, key string, ttl time.Duration, members ...string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return b.Backend.AddMembers(ctx, key, ttl, members...)
}

// What a request writes with a nonce goes with its session, when the session is deleted after any
// step of the request, and when the request goes away some steps later.
func TestNonceWhileItsSessionGoes(t *testing.T) {
	const payload = "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b"
	for what, request := range map[string]func(s *Store, ctx context.Context, sid, nonce string) error{
		"claim": func(s *Store, ctx context.Context, sid, nonce string) error {
			_, err := s.ClaimPayload(ctx, sid, payload, nonce, true)
			return err
		},
		"claim of its holder": func(s *Store, ctx context.Context, sid, nonce string) error {
			_, err := s.ClaimPayloadFromHolder(ctx, sid, payload, nonce)
			return err
		},
		"settle": func(s *Store, ctx context.Context, _, nonce string) error {
			_, _, err := s.SettleNonce(ctx, nonce)
			return err
		},
	} {
		for later := range 4 { // 3 is never
			for at := 1; ; at++ {
				ctx, cancel := context.WithCancel(context.Background())
				hooked := false
				var sid, nonce string
				var plain *Store
				s, p, steps, mem := steppedStore(func(n int) error {
					if n == at {
						hooked = true
						if err := plain.deleteWhole(context.Background(), sid); err != nil {
							t.Error(err)
						}
					}
					if later < 3 && n == at+later {
						cancel()
					}
					return nil
				})
				steps.Backend = requestBackend{steps.Backend}
				plain, sid = p, NewID("s")
				startSessions(t, plain, sid)
				nonce, err := plain.IssueNonce(ctx, sid)
				if err != nil {
					t.Fatal(err)
				}
				if err := errors.Join(
					plain.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")),
					// Its probe window is over.
					mem.Set(ctx, nonceKey(nonce, ""), mustJSON(nonceRecord{SID: sid, IssuedAt: plain.now().Add(-time.Hour)}), time.Hour),
				); err != nil {
					t.Fatal(err)
				}
				steps.n = 0
				err = request(s, ctx, sid, nonce)
				cancel()
				if !hooked {
					if at < 5 || err != nil {
						t.Errorf("%s: %d steps, %v", what, at, err)
					}
					break
				}
				if err != nil && !errors.Is(err, ErrSessionClosed) && (later == 3 || !errors.Is(err, context.Canceled)) {
					t.Errorf("%s, step %d: %v", what, at, err)
				}
				// What is stored of a payload that is claimed is released by whoever claimed it.
				if err := plain.ReleasePayload(context.Background(), sid, payload); err != nil {
					t.Error(err)
				}
				if keys := keysOf(mem, nonce, sid); len(keys) > 0 {
					t.Errorf("%s, step %d, the request goes away %d steps later: left %v", what, at, later, keys)
				}
			}
		}
	}
}

// The same payload comes in two requests: one claims it, and the session goes while the other, which
// has not seen that, claims it too.
func TestTwoClaimsWhileTheirSessionGoes(t *testing.T) {
	ctx := context.Background()
	const payload = "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b"
	for at := 1; ; at++ {
		hooked := false
		var sid, nonce string
		var plain *Store
		s, p, steps, mem := steppedStore(func(n int) error {
			if n == at {
				hooked = true
				if c, err := plain.ClaimPayloadFromHolder(ctx, sid, payload, nonce); err != nil || c != Claimed && c != InFlight {
					t.Errorf("step %d: the first claim: %v, %v", at, c, err)
				}
				if err := plain.deleteWhole(ctx, sid); err != nil {
					t.Errorf("step %d: %v", at, err)
				}
			}
			return nil
		})
		plain, sid = p, NewID("s")
		startSessions(t, plain, sid)
		var err error
		if nonce, err = plain.IssueNonce(ctx, sid); err != nil {
			t.Fatal(err)
		}
		steps.n = 0
		if c, err := s.ClaimPayloadFromHolder(ctx, sid, payload, nonce); hooked && err == nil && c != InFlight && c != NonceUnknown && c != Claimed {
			t.Errorf("step %d: %v, %v", at, c, err)
		}
		if !hooked {
			break
		}
		if err := plain.ReleasePayload(ctx, sid, payload); err != nil {
			t.Error(err)
		}
		if keys := keysOf(mem, nonce, sid); len(keys) > 0 {
			t.Errorf("step %d: left %v", at, keys)
		}
	}
}

// A session is filed under a bounded number of visitor ids, and has a bounded number of tokens and
// re-visit tests. All of them go with it, and what other sessions have of them stays.
func TestWhatASessionHasManyOf(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		startSessions(t, s, "s_1", "s_2")
		id := func(i int) string { return fmt.Sprintf("v_%d", i) }
		test := func(i int) RevisitTest {
			return RevisitTest{ID: fmt.Sprintf("r_%d", i), ExpiresAt: s.now().Add(time.Minute)}
		}
		for i := range 2 * MaxVisitors {
			for _, again := range []bool{false, true} {
				if err := s.AddVisitorSession(ctx, id(i), "s_1", time.Hour); i < MaxVisitors && err != nil || i >= MaxVisitors && !errors.Is(err, ErrVisitorsFull) {
					t.Errorf("visitor id %d, again %v: %v", i, again, err)
				}
			}
			if err := s.SaveRevisit(ctx, "s_1", test(i)); i < MaxRevisits && err != nil || i >= MaxRevisits && !errors.Is(err, ErrRevisitsFull) {
				t.Errorf("test %d: %v", i, err)
			}
			if _, err := s.IssueToken(ctx, "s_1"); i < MaxTokens && err != nil || i >= MaxTokens && !errors.Is(err, ErrTokensFull) {
				t.Errorf("token %d: %v", i, err)
			}
		}
		if err := s.AddVisitorSession(ctx, id(0), "s_2", time.Hour); err != nil {
			t.Fatal(err)
		}
		if err := s.SaveRevisit(ctx, "s_2", test(100)); err != nil {
			t.Fatal(err)
		}
		// One that is taken back leaves its place.
		if err := s.RemoveVisitorSession(ctx, id(1), "s_1"); err != nil {
			t.Fatal(err)
		}
		if err := s.AddVisitorSession(ctx, id(50), "s_1", time.Hour); err != nil {
			t.Error(err)
		}
		if err := s.deleteWhole(ctx, "s_1"); err != nil {
			t.Fatal(err)
		}
		for i := range 2*MaxVisitors + 51 {
			sids, err := s.VisitorSessions(ctx, id(i))
			_, kept, gerr := s.b.Get(ctx, visitorKey(id(i)))
			if i == 0 && (len(sids) != 1 || sids[0] != "s_2") || i != 0 && (len(sids) != 0 || kept) || err != nil || i != 0 && gerr != nil {
				t.Errorf("visitor %d has %v, %v", i, sids, err)
			}
			if _, state, err := s.Revisit(ctx, test(i).ID); (state == RevisitOpen) != (i == 100) && i <= 100 || i != 100 && state != RevisitUnknown || err != nil {
				t.Errorf("test %d is %v, %v", i, state, err)
			}
		}
		// What comes after the deletion is nothing.
		if err := s.AddVisitorSession(ctx, "v_late", "s_1", time.Hour); !errors.Is(err, ErrSessionClosed) {
			t.Errorf("a visitor id of a session that is gone: %v", err)
		}
		if err := s.SaveRevisit(ctx, "s_1", test(200)); !errors.Is(err, ErrSessionClosed) {
			t.Errorf("a test of a session that is gone: %v", err)
		}
		for _, key := range []string{visitorKey("v_late"), sessKey("s_1", ":visitors"), sessKey("s_1", ":revisit"), sessKey("s_1", ":revisits"), revisitKey("r_200", ""), revisitKey("r_200", ":known")} {
			if _, kept, err := s.b.Get(ctx, key); kept || err != nil {
				t.Errorf("%s is left, %v", key, err)
			}
		}
	})
}

// A session is filed for one hour, the one that it ends in, whatever its visitor chooses. One that
// cannot be deleted goes on from hour to hour.
func TestASessionIsFiledOnce(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		startSessions(t, s, "s_1")
		begin := s.now()
		check := func(what string, want time.Time) {
			t.Helper()
			for h := range 24 * 40 {
				hour := begin.Add(time.Duration(h-24) * time.Hour).Truncate(time.Hour)
				if filed, err := s.b.HasMember(ctx, retainBucket(hour), "s_1"); err != nil || filed != hour.Equal(want.Truncate(time.Hour)) {
					t.Errorf("%s: filed for %v: %v, %v", what, hour, filed, err)
				}
			}
		}
		month, hour := begin.Add(30*24*time.Hour), begin.Add(time.Hour)
		for _, until := range []time.Time{hour, month, hour, hour, month} {
			if err := s.ScheduleRetention(ctx, "s_1", until); err != nil {
				t.Fatal(err)
			}
			check("kept until "+until.String(), until)
		}
		for range 2 {
			if err := s.DeleteSession(ctx, "s_1"); err != nil {
				t.Fatal(err)
			}
			check("deleted", s.now())
		}
		for range 3 {
			was := s.now().Truncate(time.Hour)
			advance(time.Hour)
			if err := s.DeleteSession(ctx, "s_1"); err != nil {
				t.Fatal(err)
			}
			check("an hour later", was)
			if err := s.RefileRetention(ctx, was, "s_1"); err != nil {
				t.Fatal(err)
			}
			check("filed again", s.now())
			if err := s.RefileRetention(ctx, s.now().Truncate(time.Hour), "s_1"); err != nil {
				t.Fatal(err)
			}
			check("filed where it is", s.now())
		}
	})
}

// What a record counts among the budgets is what the store keeps of it, whatever is in it.
func TestRecordsCountWhatTheyTake(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		startSessions(t, s, "s_1")
		var admitted int64
		s.LimitObservations(func(_ context.Context, _ string, n int64) bool { admitted += n; return true })
		nonce, err := s.IssueNonce(ctx, "s_1")
		if err != nil {
			t.Fatal(err)
		}
		const text = "<<&>>\u2028\u00e9\u0001\U0001f600"
		data, err := json.Marshal(map[string]any{"z": strings.Repeat(text, 50), text: 1.50})
		if err != nil {
			t.Fatal(err)
		}
		conn := Conn{ID: "c_1", Transport: "tcp"}
		_, cerr := s.AddCapture(ctx, conn.ID, CaptureSYN, "x", nil, json.RawMessage(data))
		for _, err := range []error{
			s.OpenConn(ctx, conn), cerr,
			s.ObserveConn(ctx, conn.ID, Observation{Kind: "tls", Data: data}),
			s.ObserveSession(ctx, "s_1", Observation{Kind: "stun", Data: data}),
			s.ObserveNonce(ctx, nonce, Observation{Kind: "dns", Data: data}),
		} {
			if err != nil {
				t.Fatal(err)
			}
		}
		stored := func(key string) (n int64) {
			items, err := s.b.List(ctx, key)
			if err != nil || len(items) == 0 {
				t.Fatalf("%s: %v", key, err)
			}
			for _, item := range items {
				n += int64(len(item))
				var v any
				if err := json.Unmarshal(item, &v); err != nil {
					t.Error(err)
				}
				if bytes.Contains(item, []byte(`\u003c`)) {
					t.Errorf("%s: the record has escapes for HTML: %.100s", key, item)
				}
				line, err := canonjson.Line(v)
				if err != nil || len(line) > len(item)+1 {
					t.Errorf("%s: a record of %d bytes, %d in the bundle, %v", key, len(item), len(line), err)
				}
			}
			return n
		}
		counted := func(key string) int64 {
			v, _, err := s.b.Get(ctx, key)
			if err != nil {
				t.Fatal(err)
			}
			n, _ := strconv.ParseInt(string(v), 10, 64)
			return n
		}
		ofNonce, ofSession := stored(nonceKey(nonce, ":obs")), stored(sessKey("s_1", ":obs"))
		for what, pair := range map[string][2]int64{
			"the nonce's":       {counted(nonceKey(nonce, ":obsbytes")), ofNonce},
			"the session's":     {counted(sessKey("s_1", ":obsbytes")), ofNonce + ofSession},
			"the admitted ones": {admitted, ofNonce + ofSession},
			"the connection's":  {counted(connKey("c_1", ":obsbytes")), stored(connKey("c_1", ":obs"))},
			"the captures":      {counted(connKey("c_1", ":capbytes")), stored(connKey("c_1", ":captures"))},
		} {
			if pair[0] != pair[1] {
				t.Errorf("%s count %d bytes and take %d", what, pair[0], pair[1])
			}
		}
	})
}

// A connection gives up its captures while no session uses it.
func TestDropCaptures(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		startSessions(t, s, "s_1")
		if err := s.OpenConn(ctx, Conn{ID: "c_1", Transport: "tcp"}); err != nil {
			t.Fatal(err)
		}
		for _, kind := range []string{CaptureSYN, CaptureHTTP2Preface} {
			if _, err := s.AddCapture(ctx, "c_1", kind, "x", []byte(kind), nil); err != nil {
				t.Fatal(err)
			}
		}
		if err := s.RefuseCapture(ctx, "c_1"); err != nil {
			t.Fatal(err)
		}
		check := func(want bool, captures int, dropped int64) {
			t.Helper()
			ok, err := s.DropCaptures(ctx, "c_1")
			rec, _, rerr := s.ConnRecord(ctx, "c_1")
			if ok != want || err != nil || rerr != nil || len(rec.Captures) != captures || rec.Dropped != dropped {
				t.Errorf("DropCaptures = %v, %v; the connection has %d and dropped %d, %v", ok, err, len(rec.Captures), rec.Dropped, rerr)
			}
		}
		check(true, 0, 3)
		check(true, 0, 3)
		if _, err := s.AddCapture(ctx, "c_1", CaptureSYN, "x", []byte("syn"), nil); err != nil {
			t.Fatal(err)
		}
		if err := s.BindConn(ctx, "c_1", "s_1"); err != nil {
			t.Fatal(err)
		}
		check(false, 1, 3)
		for sid, want := range map[string]bool{"s_1": true, "s_2": false} {
			if bound, err := s.ConnBound(ctx, "c_1", sid); bound != want || err != nil {
				t.Errorf("%s: bound %v, %v", sid, bound, err)
			}
		}
	})
}

// Redis does the steps of a deletion as the memory backend does.
func TestRenameAndMove(t *testing.T) {
	ctx := context.Background()
	for _, bc := range backends {
		t.Run(bc.name, func(t *testing.T) {
			clk := &clock{t: time.Unix(1000, 0)}
			b, advance := bc.make(t, clk)
			check := func(what string, got, want any) {
				t.Helper()
				if fmt.Sprint(got) != fmt.Sprint(want) {
					t.Errorf("%s: %v, want %v", what, got, want)
				}
			}
			ok, err := b.Rename(ctx, "{a}", "{a}:b")
			check("rename nothing", []any{ok, err}, []any{false, nil})
			_ = b.Set(ctx, "{a}", []byte("1"), time.Minute)
			_ = b.Set(ctx, "{a}:b", []byte("2"), time.Hour)
			ok, err = b.Rename(ctx, "{a}", "{a}:b")
			check("rename", []any{ok, err}, []any{true, nil})
			v, ok, _ := b.Get(ctx, "{a}:b")
			check("the new name", []any{string(v), ok}, []any{"1", true})
			_, ok, _ = b.Get(ctx, "{a}")
			check("the old name", ok, false)

			_ = b.AddMembers(ctx, "from", time.Minute, "x", "y")
			ok, err = b.MoveMember(ctx, "from", "to", "z", time.Hour)
			check("move what is not there", []any{ok, err}, []any{false, nil})
			ok, err = b.MoveMember(ctx, "nothing", "to", "z", time.Hour)
			check("move from nothing", []any{ok, err}, []any{false, nil})
			ok, err = b.MoveMember(ctx, "from", "to", "x", time.Hour)
			check("move", []any{ok, err}, []any{true, nil})
			ok, err = b.MoveMember(ctx, "to", "to", "x", time.Minute)
			check("move to where it is", []any{ok, err}, []any{true, nil})
			advance(2 * time.Minute)
			_, ok, _ = b.Get(ctx, "{a}:b")
			check("the new name keeps its TTL", ok, false)
			m, _ := b.Members(ctx, "to")
			check("the set lives on", m, []string{"x"})
			m, _ = b.Members(ctx, "from")
			check("the other one ends", m, []string{})
			advance(time.Hour)
			m, _ = b.Members(ctx, "to")
			check("the set ends", m, []string{})
		})
	}
}

// An observation that a budget refuses beside the deletion of its session leaves nothing,
// whatever step of one the other falls into.
func TestRefusedObservationWhileItsSessionGoes(t *testing.T) {
	ctx := context.Background()
	for _, refuse := range []string{"by its network", "by the nonce's budget", "by the series"} {
		for _, deletionFirst := range []bool{false, true} {
			for at := 1; ; at++ {
				hooked := false
				var sid, nonce string
				var plain *Store
				observe := func(s *Store) error {
					if refuse == "by the series" {
						return s.ObserveNonceSeries(ctx, nonce, seriesQuery("192.0.2.53"), "dns", "198.51.100.0/24", 1)
					}
					return s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53"))
				}
				ended := func(err error) bool {
					return err == nil || errors.Is(err, ErrNonceClosed) || errors.Is(err, ErrSessionFull) || errors.Is(err, ErrNonceFull) || errors.Is(err, ErrSeriesFull)
				}
				s, p, steps, mem := steppedStore(func(n int) error {
					if n != at {
						return nil
					}
					hooked = true
					if deletionFirst {
						if err := observe(plain); !ended(err) {
							t.Errorf("step %d: %v", at, err)
						}
					} else if err := plain.deleteWhole(ctx, sid); err != nil {
						t.Errorf("step %d: %v", at, err)
					}
					return nil
				})
				plain = p
				if refuse == "by its network" {
					for _, st := range []*Store{s, p} {
						st.LimitObservations(func(context.Context, string, int64) bool { return false })
					}
				}
				sid = NewID("s")
				startSessions(t, plain, sid)
				var err error
				if nonce, err = plain.IssueNonce(ctx, sid); err != nil {
					t.Fatal(err)
				}
				// One of another kind was refused before.
				if err := plain.dropObservation(ctx, nonce, sid, "stun", time.Hour, ErrSessionFull); !errors.Is(err, ErrSessionFull) || len(keysOf(mem, ":dropped:stun")) != 1 {
					t.Fatal(err)
				}
				switch refuse {
				case "by the nonce's budget":
					if _, err := mem.IncrBy(ctx, nonceKey(nonce, ":obscount"), MaxNonceObservations, time.Hour); err != nil {
						t.Fatal(err)
					}
				case "by the series":
					if err := plain.ObserveNonceSeries(ctx, nonce, seriesQuery("192.0.2.53"), "dns", "192.0.2.0/24", 1); err != nil {
						t.Fatal(err)
					}
				}
				steps.n = 0
				if deletionFirst {
					if err := s.deleteWhole(ctx, sid); err != nil {
						t.Errorf("step %d: %v", at, err)
					}
				} else if err := observe(s); !ended(err) {
					t.Errorf("step %d: %v", at, err)
				}
				if !hooked {
					if at < 5 {
						t.Errorf("refused %s, deletion first %v: %d steps", refuse, deletionFirst, at)
					}
					break
				}
				if keys := keysOf(mem, nonce, sid); len(keys) > 0 {
					t.Errorf("refused %s, deletion first %v, step %d: left %v", refuse, deletionFirst, at, keys)
				}
			}
		}
	}
}

// A connection over TCP that a session binds is told from one over QUIC, until the session goes.
func TestHasTCPConn(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		startSessions(t, s, "s_1", "s_2")
		for id, transport := range map[string]string{"c_quic": "quic", "c_tcp": "tcp"} {
			if err := s.OpenConn(ctx, Conn{ID: id, Transport: transport}); err != nil {
				t.Fatal(err)
			}
		}
		has := func(sid string, want bool) {
			t.Helper()
			if got, err := s.HasTCPConn(ctx, sid); err != nil || got != want {
				t.Errorf("%s has a connection over TCP: %v, %v", sid, got, err)
			}
		}
		for _, sid := range []string{"s_1", "s_2"} {
			if err := s.BindConn(ctx, "c_quic", sid); err != nil {
				t.Fatal(err)
			}
			has(sid, false)
		}
		if err := s.BindConn(ctx, "c_gone", "s_1"); !errors.Is(err, ErrConnGone) {
			t.Fatal(err)
		}
		has("s_1", false)
		if err := s.BindConn(ctx, "c_tcp", "s_1"); err != nil {
			t.Fatal(err)
		}
		has("s_1", true)
		has("s_2", false)
		if err := s.deleteWhole(ctx, "s_1"); err != nil {
			t.Fatal(err)
		}
		has("s_1", false)
	})
}

// deleteWhole deletes a session and its mark.
func (s *Store) deleteWhole(ctx context.Context, sid string) error {
	if err := s.DeleteSession(ctx, sid); err != nil {
		return err
	}
	return s.FinishDeletion(ctx, sid)
}
