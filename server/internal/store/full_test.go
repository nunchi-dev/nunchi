package store

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

var errFull = errors.New("OOM command not allowed when used memory > 'maxmemory'.")

// fullBackend refuses, while it is full, what Redis refuses when it has no memory left and may
// evict nothing: whatever could take more. Deletions and renames go through.
type fullBackend struct {
	Backend
	full   bool
	broken func(key string) bool // keys that cannot be deleted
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
	if err := s.DeleteSession(ctx, sid); err != nil {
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
	if err := s.DeleteSession(ctx, sid); !errors.Is(err, errStep) {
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
	if err := s.DeleteSession(ctx, sid); err != nil {
		t.Error(err)
	}
	if left := keysOf(mem, sid, nonce, conn); len(left) != 0 {
		t.Errorf("left %v", left)
	}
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
					} else if err := plain.DeleteSession(ctx, sid); err != nil {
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
					if err := s.DeleteSession(ctx, sid); err != nil {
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
		if err := s.DeleteSession(ctx, "s_1"); err != nil {
			t.Fatal(err)
		}
		has("s_1", false)
	})
}
