package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

// clock is a settable test clock shared by the store and the memory backend.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

type backendCase struct {
	name string
	// make returns a backend and a function that advances backend time.
	make func(t *testing.T, clk *clock) (Backend, func(time.Duration))
}

var backends = []backendCase{
	{"memory", func(t *testing.T, clk *clock) (Backend, func(time.Duration)) {
		return NewMemoryBackend(clk.Now), clk.Advance
	}},
	{"redis", func(t *testing.T, clk *clock) (Backend, func(time.Duration)) {
		mr := miniredis.RunT(t)
		client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
		t.Cleanup(func() { client.Close() })
		return NewRedisBackend(client, "test:"), func(d time.Duration) {
			clk.Advance(d)
			mr.FastForward(d)
		}
	}},
}

// eachBackend runs f against a fresh Store on every backend.
func eachBackend(t *testing.T, f func(t *testing.T, s *Store, advance func(time.Duration))) {
	for _, bc := range backends {
		t.Run(bc.name, func(t *testing.T) {
			clk := &clock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
			b, advance := bc.make(t, clk)
			s := New(b, NewMemoryBlobs(), Options{Now: clk.Now})
			f(t, s, advance)
		})
	}
}

func TestBackendPrimitives(t *testing.T) {
	ctx := context.Background()
	for _, bc := range backends {
		t.Run(bc.name, func(t *testing.T) {
			clk := &clock{t: time.Unix(0, 0)}
			b, advance := bc.make(t, clk)
			if ok, _ := b.SetNX(ctx, "k", []byte("1"), time.Minute); !ok {
				t.Fatal("SetNX on a new key failed")
			}
			if ok, _ := b.SetNX(ctx, "k", []byte("2"), time.Minute); ok {
				t.Fatal("SetNX overwrote a key")
			}
			if v, ok, _ := b.Get(ctx, "k"); !ok || string(v) != "1" {
				t.Fatalf("Get = %q, %v", v, ok)
			}
			if err := b.Append(ctx, "k", time.Minute, []byte("x")); !errors.Is(err, ErrWrongType) {
				t.Errorf("Append on a string key: %v, want ErrWrongType", err)
			}
			_ = b.Append(ctx, "l", time.Minute, []byte("a"), []byte("b"))
			_ = b.Append(ctx, "l", time.Minute, []byte("c"))
			if l, _ := b.List(ctx, "l"); len(l) != 3 || string(bytes.Join(l, nil)) != "abc" {
				t.Errorf("List = %q", l)
			}
			_ = b.AddMembers(ctx, "s", time.Minute, "x", "y", "x")
			if m, _ := b.Members(ctx, "s"); len(m) != 2 {
				t.Errorf("Members = %v", m)
			}
			_ = b.SetFields(ctx, "h", time.Minute, map[string][]byte{"a": []byte("1")})
			_ = b.SetFields(ctx, "h", time.Minute, map[string][]byte{"b": []byte("2")})
			if f, _ := b.Fields(ctx, "h"); len(f) != 2 || string(f["b"]) != "2" {
				t.Errorf("Fields = %v", f)
			}
			_ = b.RemoveMembers(ctx, "s", "x", "missing")
			if m, _ := b.Members(ctx, "s"); len(m) != 1 || m[0] != "y" {
				t.Errorf("Members after RemoveMembers = %v", m)
			}
			_ = b.DelFields(ctx, "h", "a")
			if f, _ := b.Fields(ctx, "h"); len(f) != 1 || f["a"] != nil {
				t.Errorf("Fields after DelFields = %v", f)
			}
			if err := b.RemoveMembers(ctx, "h", "a"); !errors.Is(err, ErrWrongType) {
				t.Errorf("RemoveMembers on a hash: %v, want ErrWrongType", err)
			}
			if b.RemoveMembers(ctx, "none", "a") != nil || b.DelFields(ctx, "none", "a") != nil {
				t.Errorf("removal from a missing key failed")
			}
			if n, _ := b.Incr(ctx, "c", time.Minute); n != 1 {
				t.Errorf("Incr = %d", n)
			}
			if n, _ := b.Incr(ctx, "c", time.Minute); n != 2 {
				t.Errorf("Incr = %d", n)
			}
			if n, _ := b.IncrBy(ctx, "c", 40, time.Minute); n != 42 {
				t.Errorf("IncrBy(40) = %d", n)
			}
			if n, _ := b.IncrBy(ctx, "c", -42, time.Minute); n != 0 {
				t.Errorf("IncrBy(-42) = %d", n)
			}
			if n, _ := b.IncrBy(ctx, "c2", 7, time.Minute); n != 7 {
				t.Errorf("IncrBy on a new counter = %d", n)
			}
			if _, err := b.IncrBy(ctx, "l", 1, time.Minute); !errors.Is(err, ErrWrongType) {
				t.Errorf("IncrBy on a list: %v, want ErrWrongType", err)
			}
			_ = b.Set(ctx, "forever", []byte("v"), 0)
			advance(2 * time.Minute)
			for _, key := range []string{"k", "l", "s", "h", "c", "c2"} {
				if v, ok, _ := b.Get(ctx, key); ok {
					t.Errorf("%s survived its TTL: %q", key, v)
				}
				if l, _ := b.List(ctx, key); len(l) != 0 && key == "l" {
					t.Errorf("list survived its TTL")
				}
			}
			if _, ok, _ := b.Get(ctx, "forever"); !ok {
				t.Errorf("key without TTL expired")
			}
			_ = b.Del(ctx, "forever")
			if _, ok, _ := b.Get(ctx, "forever"); ok {
				t.Errorf("Del did not delete")
			}
		})
	}
}

func TestClaimPayloadDedup(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		sid := NewID("s")
		startSessions(t, s, sid)
		nonce, err := s.IssueNonce(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		p1, p2 := "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b", "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0c"
		other := NewID("s")
		startSessions(t, s, other)

		steps := []struct {
			name          string
			sid, pid, non string
			require       bool
			want          Claim
		}{
			{"first send", sid, p1, nonce, true, Claimed},
			{"sendBeacon duplicate while the first is in flight", sid, p1, nonce, true, InFlight},
			{"same nonce, other payload", sid, p2, nonce, true, NonceReused},
			{"unknown nonce", sid, p2, "n_never_issued_0000", true, NonceUnknown},
			{"retry after reload with a fresh nonce", sid, p1, "n_fresh_page_nonce", false, InFlight},
			{"other session reuses nonce", other, p2, nonce, false, NonceReused},
		}
		for _, st := range steps {
			got, err := s.ClaimPayload(ctx, st.sid, st.pid, st.non, st.require)
			if err != nil {
				t.Fatalf("%s: %v", st.name, err)
			}
			if got != st.want {
				t.Errorf("%s: claim = %v, want %v", st.name, got, st.want)
			}
		}
		// A session that is not there gets nothing, and takes nothing of another's.
		if _, err := s.ClaimPayload(ctx, NewID("s"), p2, nonce, false); !errors.Is(err, ErrSessionClosed) {
			t.Errorf("a session that is not there claims: %v", err)
		}
		if st, ok, err := s.NonceState(ctx, nonce); !ok || st.SID != sid || st.UsedBy != p1 || err != nil {
			t.Errorf("the nonce: %+v, %v, %v", st, ok, err)
		}

		// A failed store releases the claim so that the retry is accepted.
		if err := s.ReleasePayload(ctx, sid, p1); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.ClaimPayload(ctx, sid, p1, nonce, true); got != Claimed {
			t.Errorf("retry after release: %v", got)
		}
		seg := Segment{PayloadID: p1, Mode: "full", Nonce: nonce, ReceivedAt: s.now()}
		if err := s.CommitSegment(ctx, sid, seg); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.ClaimPayload(ctx, sid, p1, nonce, true); got != Duplicate {
			t.Errorf("after commit: %v", got)
		}
		segs, _ := s.Segments(ctx, sid)
		if len(segs) != 1 || segs[0].PayloadID != p1 {
			t.Errorf("segments = %+v", segs)
		}
		// The payload consumed the nonce: it no longer resolves, so it can add no evidence.
		if got, ok, _ := s.NonceSession(ctx, nonce); ok {
			t.Errorf("NonceSession of a consumed nonce = %q, %v", got, ok)
		}
		if st, ok, _ := s.NonceState(ctx, nonce); !ok || st.SID != sid || st.UsedBy != p1 || st.Open() {
			t.Errorf("NonceState = %+v, %v", st, ok)
		}
	})
}

// Concurrent duplicates (fetch and sendBeacon arriving together) must produce one claim.
func TestClaimPayloadConcurrent(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		sid := NewID("s")
		startSessions(t, s, sid)
		nonce, _ := s.IssueNonce(ctx, sid)
		var wg sync.WaitGroup
		results := make(chan Claim, 16)
		for range 16 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				c, err := s.ClaimPayload(ctx, sid, "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b", nonce, true)
				if err != nil {
					t.Error(err)
				}
				results <- c
			}()
		}
		wg.Wait()
		close(results)
		claimed := 0
		for c := range results {
			switch c {
			case Claimed:
				claimed++
			case Duplicate, InFlight:
			default:
				t.Errorf("unexpected claim %v", c)
			}
		}
		if claimed != 1 {
			t.Errorf("%d claims, want exactly 1", claimed)
		}
	})
}

func TestConnectionCorrelation(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s")
		startSessions(t, s, sid)
		bound, unbound := NewID("c"), NewID("c")
		for _, id := range []string{bound, unbound} {
			if err := s.OpenConn(ctx, Conn{ID: id, Transport: "tcp", Remote: "192.0.2.1:50000", Local: "198.51.100.1:443"}); err != nil {
				t.Fatal(err)
			}
			if _, err := s.AddCapture(ctx, id, CaptureTLSClientHello, "application/octet-stream", []byte("hello"), map[string]int{"records": 1}); err != nil {
				t.Fatal(err)
			}
		}
		if err := s.BindConn(ctx, bound, sid); err != nil {
			t.Fatal(err)
		}
		if err := s.ObserveConn(ctx, bound, Observation{Kind: ObservationRTT, Signal: "net.rtt", Data: json.RawMessage(`{ "rttUs": 1500 }`)}); err != nil {
			t.Fatal(err)
		}
		advance(11 * time.Minute) // beyond ConnTTL, within SessionTTL

		if _, ok, _ := s.ConnRecord(ctx, unbound); ok {
			t.Errorf("unbound connection outlived ConnTTL")
		}
		conns, err := s.SessionConns(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		if len(conns) != 1 || conns[0].ID != bound {
			t.Fatalf("session conns = %+v", conns)
		}
		rec := conns[0]
		if len(rec.Captures) != 1 || rec.Captures[0].SHA256 != Digest([]byte("hello")) || string(rec.Captures[0].Meta) != `{"records":1}` {
			t.Errorf("captures = %+v", rec.Captures)
		}
		if len(rec.Observations) != 1 || string(rec.Observations[0].Data) != `{"rttUs":1500}` || rec.Observations[0].ConnID != bound {
			t.Errorf("observations = %+v", rec.Observations)
		}
		if len(rec.Sessions) != 1 || rec.Sessions[0] != sid {
			t.Errorf("sessions = %v", rec.Sessions)
		}
		if content, err := s.Blobs().Get(ctx, rec.Captures[0].SHA256); err != nil || string(content) != "hello" {
			t.Errorf("capture content = %q, %v", content, err)
		}
	})
}

func TestProbeObservationsJoinSessions(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s")
		startSessions(t, s, sid)
		nonce, _ := s.IssueNonce(ctx, sid)
		// The DNS query for <nonce>.r.example arrives before anything else is known.
		if err := s.ObserveNonce(ctx, nonce, Observation{Kind: ObservationDNS, Signal: "net.dns.resolver", Data: json.RawMessage(`{"resolver":"192.0.2.53"}`)}); err != nil {
			t.Fatal(err)
		}
		advance(time.Second)
		if err := s.ObserveSession(ctx, sid, Observation{Kind: ObservationSTUN, Data: json.RawMessage(`{"srflx":"203.0.113.9:4242"}`)}); err != nil {
			t.Fatal(err)
		}
		// A nonce the server never issued takes no observation, even when a replayed payload
		// later uses it.
		lateNonce := "n_page_two_nonce"
		if err := s.ObserveNonce(ctx, lateNonce, Observation{Kind: "css", Data: json.RawMessage(`{"hit":"prefers-dark"}`)}); !errors.Is(err, ErrNonceClosed) {
			t.Errorf("observation for an unissued nonce: %v", err)
		}
		if c, err := s.ClaimPayload(ctx, sid, "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0d", lateNonce, false); err != nil || c != Claimed {
			t.Fatalf("claim: %v %v", c, err)
		}
		obs, err := s.SessionObservations(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		kinds := make([]string, len(obs))
		for i, o := range obs {
			kinds[i] = o.Kind
		}
		if strings.Join(kinds, ",") != "dns,stun" {
			t.Errorf("observation kinds = %v", kinds)
		}
		if obs[0].Nonce != nonce {
			t.Errorf("dns observation nonce = %q", obs[0].Nonce)
		}
		for _, bad := range []Observation{
			{Kind: "../etc", Data: json.RawMessage(`{}`)},
			{Kind: "dns", Data: json.RawMessage(`[1]`)},
			{Kind: "dns", Data: json.RawMessage(`{"a":`)},
		} {
			if err := s.ObserveSession(ctx, sid, bad); err == nil {
				t.Errorf("accepted invalid observation %+v", bad)
			}
		}
	})
}

func TestCollectionState(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		sid, other := NewID("s"), NewID("s")
		if _, ok, err := s.Collected(ctx, sid); ok || err != nil {
			t.Fatalf("a new session has collected something: %v", err)
		}
		at := s.now()
		for _, step := range []struct{ env, signal string }{{"a", "env.navigator"}, {"b", "env.screen"}, {"c", ""}} {
			signals := map[string]SignalState{}
			if step.signal != "" {
				signals[step.signal] = SignalState{CollectedAt: at, Version: 1, Outcome: "ok"}
			}
			if err := s.UpdateCollected(ctx, sid, step.env, signals); err != nil {
				t.Fatal(err)
			}
		}
		st, ok, err := s.Collected(ctx, sid)
		if err != nil || !ok || st.EnvDigest != "c" || len(st.Signals) != 2 || st.Signals["env.screen"].Version != 1 {
			t.Errorf("collected %+v, %v, %v", st, ok, err)
		}
		if _, ok, _ := s.Collected(ctx, other); ok {
			t.Error("another session shares the state")
		}
	})
}

func TestRateLimit(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		allowed := 0
		for range 15 {
			if ok, err := s.Allow(ctx, "plan", "s_session", 10, time.Minute); err != nil {
				t.Fatal(err)
			} else if ok {
				allowed++
			}
		}
		if allowed != 10 {
			t.Errorf("allowed %d of 15, want 10", allowed)
		}
		advance(time.Minute)
		if ok, _ := s.Allow(ctx, "plan", "s_session", 10, time.Minute); !ok {
			t.Errorf("limit did not reset in the next window")
		}
		if ok, _ := s.Allow(ctx, "plan", "other key with spaces", 0, time.Minute); !ok {
			t.Errorf("a zero limit must disable the check")
		}
	})
}

func TestKeyPartsAreEscaped(t *testing.T) {
	if part("s_8f2c41d0a7e94b1c") != "s_8f2c41d0a7e94b1c" {
		t.Errorf("safe part was rewritten")
	}
	for _, bad := range []string{"a:b", "", strings.Repeat("x", 129), "n\nx", "../x"} {
		if got := part(bad); !strings.HasPrefix(got, "~") || len(got) != 65 {
			t.Errorf("part(%q) = %q", bad, got)
		}
	}
}
