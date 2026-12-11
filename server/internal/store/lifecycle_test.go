package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

// Regression tests for the evidence lifecycle: nonce consumption, claim leases, atomic commits,
// evidence lifetimes, the bundle feed and blob durability.

func dnsObservation(resolver string) Observation {
	return Observation{Kind: ObservationDNS, Signal: "net.dns.resolver", Data: json.RawMessage(`{"resolver":"` + resolver + `"}`)}
}

// storePayload claims and commits one payload with nonce.
func storePayload(t *testing.T, s *Store, sid, pid, nonce string) {
	t.Helper()
	ctx := context.Background()
	if c, err := s.ClaimPayload(ctx, sid, pid, nonce, true); err != nil || c != Claimed {
		t.Fatalf("claim %s: %v %v", pid, c, err)
	}
	if err := s.CommitSegment(ctx, sid, Segment{PayloadID: pid, Mode: "full", Nonce: nonce, ReceivedAt: s.now()}); err != nil {
		t.Fatal(err)
	}
}

// A payload consumes its nonce: from then on the nonce resolves to nothing and takes no probe
// observation, however long the session lives.
func TestConsumedNonceAddsNoEvidence(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s")
		if _, _, err := s.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		nonce, _ := s.IssueNonce(ctx, sid)
		if got, ok, _ := s.NonceSession(ctx, nonce); !ok || got != sid {
			t.Fatalf("fresh nonce: %q %v", got, ok)
		}
		if err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")); err != nil {
			t.Fatal(err)
		}
		storePayload(t, s, sid, "0192f4a1-7b3c-7e2d-9a10-000000000001", nonce)
		for _, step := range []time.Duration{0, 25 * time.Hour, 5 * 24 * time.Hour} {
			advance(step)
			if got, ok, err := s.NonceSession(ctx, nonce); ok || err != nil {
				t.Errorf("+%v: consumed nonce resolves to %q (%v)", step, got, err)
			}
			if err := s.ObserveNonce(ctx, nonce, dnsObservation("203.0.113.66")); !errors.Is(err, ErrNonceClosed) {
				t.Errorf("+%v: observation under a consumed nonce: %v", step, err)
			}
		}
		obs, held, err := s.SealableObservations(ctx, sid)
		if err != nil || len(held) != 0 || len(obs) != 1 || !strings.Contains(string(obs[0].Data), "192.0.2.53") {
			t.Errorf("sealable observations = %+v held %v, %v", obs, held, err)
		}
	})
}

// The observations of a nonce that could still claim a payload wait until it closes: a bundle
// never names an open nonce.
func TestSealableObservationsWaitForTheirNonce(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s")
		if _, _, err := s.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		n1, _ := s.IssueNonce(ctx, sid)
		n2, _ := s.IssueNonce(ctx, sid)
		for _, n := range []string{n1, n2} {
			if err := s.ObserveNonce(ctx, n, dnsObservation("192.0.2.53")); err != nil {
				t.Fatal(err)
			}
		}
		if err := s.ObserveSession(ctx, sid, Observation{Kind: ObservationSTUN, Data: json.RawMessage(`{"srflx":"203.0.113.9:4242"}`)}); err != nil {
			t.Fatal(err)
		}
		check := func(when string, wantNonces []string, wantHeld []string) {
			t.Helper()
			obs, held, err := s.SealableObservations(ctx, sid)
			if err != nil {
				t.Fatal(err)
			}
			var nonces []string
			for _, o := range obs {
				if o.Nonce != "" {
					nonces = append(nonces, o.Nonce)
				}
			}
			slices.Sort(nonces)
			slices.Sort(wantNonces)
			slices.Sort(wantHeld)
			if !slices.Equal(nonces, wantNonces) || !slices.Equal(held, wantHeld) || len(obs) != len(wantNonces)+1 {
				t.Errorf("%s: sealable nonces %v (want %v), held %v (want %v)", when, nonces, wantNonces, held, wantHeld)
			}
		}
		check("both open", nil, []string{n1, n2})
		storePayload(t, s, sid, "0192f4a1-7b3c-7e2d-9a10-000000000002", n1)
		check("n1 consumed", []string{n1}, []string{n2})
		advance(25 * time.Hour) // past NonceTTL: n2 can no longer claim a payload
		check("n2 expired", []string{n1, n2}, nil)
	})
}

// A session retained for 30 days keeps its connections and observations for 30 days, however
// often it is resumed; a reseal on day 9 sees everything from day 0.
func TestEvidenceLivesUntilRetentionEnds(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s")
		sess, _, err := s.StartSession(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.ScheduleRetention(ctx, sid, sess.CreatedAt.Add(time.Hour)); err != nil { // a visit
			t.Fatal(err)
		}
		bind := func(id string) {
			t.Helper()
			if err := s.OpenConn(ctx, Conn{ID: id, Transport: "tcp", Remote: "192.0.2.1:50000"}); err != nil {
				t.Fatal(err)
			}
			if _, err := s.AddCapture(ctx, id, CaptureTLSClientHello, "application/octet-stream", []byte(id), nil); err != nil {
				t.Fatal(err)
			}
			if err := s.BindConn(ctx, id, sid); err != nil {
				t.Fatal(err)
			}
		}
		c1, c2 := NewID("c"), NewID("c")
		bind(c1)
		nonce, _ := s.IssueNonce(ctx, sid)
		if err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")); err != nil {
			t.Fatal(err)
		}
		storePayload(t, s, sid, "0192f4a1-7b3c-7e2d-9a10-000000000003", nonce)
		if err := s.ScheduleRetention(ctx, sid, sess.CreatedAt.Add(30*24*time.Hour)); err != nil { // opt-in
			t.Fatal(err)
		}
		advance(5 * 24 * time.Hour)
		if _, _, err := s.StartSession(ctx, sid); err != nil { // the visitor returns
			t.Fatal(err)
		}
		bind(c2)
		advance(4 * 24 * time.Hour) // day 9: past SessionTTL for what day 0 wrote

		conns, err := s.SessionConns(ctx, sid)
		if err != nil || len(conns) != 2 {
			t.Fatalf("day 9: conns = %d, %v", len(conns), err)
		}
		obs, _, err := s.SealableObservations(ctx, sid)
		if err != nil || len(obs) != 1 {
			t.Errorf("day 9: observations = %d, %v", len(obs), err)
		}
		if segs, err := s.Segments(ctx, sid); err != nil || len(segs) != 1 {
			t.Errorf("day 9: segments = %d, %v", len(segs), err)
		}
		if _, ok, _ := s.Session(ctx, sid); !ok {
			t.Error("day 9: the session record expired before its retention")
		}

		// Losing a listed connection is an error, never a silently shorter list.
		if err := s.b.Del(ctx, connKey(c1, "")); err != nil {
			t.Fatal(err)
		}
		if _, err := s.SessionConns(ctx, sid); !errors.Is(err, ErrEvidenceMissing) {
			t.Errorf("missing connection: %v", err)
		}
	})
}

// A connection whose record expired before any request bound it is not bound.
func TestBindConnAfterItsRecordExpired(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid, id := NewID("s"), NewID("c")
		startSessions(t, s, sid)
		if err := s.OpenConn(ctx, Conn{ID: id, Transport: "tcp"}); err != nil {
			t.Fatal(err)
		}
		if err := s.BindConn(ctx, id, NewID("s")); !errors.Is(err, ErrSessionClosed) {
			t.Errorf("binding for an unknown session: %v", err)
		}
		advance(11 * time.Minute) // past ConnTTL
		if err := s.BindConn(ctx, id, sid); !errors.Is(err, ErrConnGone) {
			t.Errorf("bind: %v", err)
		}
		if conns, err := s.SessionConns(ctx, sid); err != nil || len(conns) != 0 {
			t.Errorf("conns = %+v, %v", conns, err)
		}
	})
}

// A pending claim is never answered as a duplicate, and a claim whose holder vanished expires so
// that a retry stores the payload.
func TestPendingClaimLease(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s")
		startSessions(t, s, sid)
		nonce, _ := s.IssueNonce(ctx, sid)
		pid := "0192f4a1-7b3c-7e2d-9a10-000000000004"
		if c, err := s.ClaimPayload(ctx, sid, pid, nonce, true); err != nil || c != Claimed {
			t.Fatalf("claim: %v %v", c, err)
		}
		if c, _ := s.ClaimPayload(ctx, sid, pid, nonce, true); c != InFlight {
			t.Errorf("while pending: %v", c)
		}
		advance(s.Options().ClaimLease + time.Second) // the holder crashed or lost its client
		if c, err := s.ClaimPayload(ctx, sid, pid, nonce, true); err != nil || c != Claimed {
			t.Fatalf("retry after the lease: %v %v", c, err)
		}
		seg := Segment{PayloadID: pid, Mode: "full", Nonce: nonce, ReceivedAt: s.now()}
		if err := s.CommitSegment(ctx, sid, seg); err != nil {
			t.Fatal(err)
		}
		// The first holder wakes up and commits: the claim is stored, nothing is appended.
		if err := s.CommitSegment(ctx, sid, seg); err != nil {
			t.Errorf("late commit: %v", err)
		}
		if segs, _ := s.Segments(ctx, sid); len(segs) != 1 {
			t.Errorf("segments = %d, want 1", len(segs))
		}
		if c, _ := s.ClaimPayload(ctx, sid, pid, nonce, true); c != Duplicate {
			t.Errorf("after commit: %v", c)
		}
	})
}

// faultyBackend injects one failure into a Backend.
type faultyBackend struct {
	Backend
	mu sync.Mutex
	// failAddMembers makes the next AddMembers on a key with this suffix fail.
	failAddMembers string
	// failAfterSwap makes the next SwapAppend that takes effect report an error.
	failAfterSwap bool
	// hookKey and hook: hook runs once, just before the next Append to hookKey.
	hookKey string
	hook    func()
}

// beforeAppend makes f run once, just before the next Append to key.
func (f *faultyBackend) beforeAppend(key string, hook func()) {
	f.mu.Lock()
	f.hookKey, f.hook = key, hook
	f.mu.Unlock()
}

func (f *faultyBackend) Append(ctx context.Context, key string, ttl time.Duration, values ...[]byte) error {
	f.mu.Lock()
	var hook func()
	if f.hook != nil && key == f.hookKey {
		hook, f.hook = f.hook, nil
	}
	f.mu.Unlock()
	if hook != nil {
		hook()
	}
	return f.Backend.Append(ctx, key, ttl, values...)
}

func (f *faultyBackend) AddMembers(ctx context.Context, key string, ttl time.Duration, members ...string) error {
	f.mu.Lock()
	fail := f.failAddMembers != "" && strings.HasSuffix(key, f.failAddMembers)
	if fail {
		f.failAddMembers = ""
	}
	f.mu.Unlock()
	if fail {
		return errors.New("sadd failed")
	}
	return f.Backend.AddMembers(ctx, key, ttl, members...)
}

func (f *faultyBackend) SwapAppend(ctx context.Context, key string, old, new []byte, ttl time.Duration, list string, listTTL time.Duration, item []byte) (bool, []byte, error) {
	ok, cur, err := f.Backend.SwapAppend(ctx, key, old, new, ttl, list, listTTL, item)
	f.mu.Lock()
	defer f.mu.Unlock()
	if ok && f.failAfterSwap {
		f.failAfterSwap = false
		return false, nil, errors.New("i/o timeout")
	}
	return ok, cur, err
}

func eachFaultyBackend(t *testing.T, f func(t *testing.T, s *Store, fb *faultyBackend)) {
	for _, bc := range backends {
		t.Run(bc.name, func(t *testing.T) {
			clk := &clock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
			b, _ := bc.make(t, clk)
			fb := &faultyBackend{Backend: b}
			f(t, New(fb, NewMemoryBlobs(), Options{Now: clk.Now}), fb)
		})
	}
}

// ClaimPayload answers Claimed only when the claim is complete; a failed claim leaves nothing
// pending, so the retry is not answered as a duplicate.
func TestFailedClaimLeavesNothingPending(t *testing.T) {
	ctx := context.Background()
	eachFaultyBackend(t, func(t *testing.T, s *Store, fb *faultyBackend) {
		sid := NewID("s")
		startSessions(t, s, sid)
		nonce, _ := s.IssueNonce(ctx, sid)
		pid := "0192f4a1-7b3c-7e2d-9a10-000000000005"
		fb.failAddMembers = ":nonces"
		if c, err := s.ClaimPayload(ctx, sid, pid, nonce, true); err == nil {
			t.Fatalf("claim with a failing backend: %v, nil error", c)
		}
		if c, err := s.ClaimPayload(ctx, sid, pid, nonce, true); err != nil || c != Claimed {
			t.Errorf("retry: %v %v", c, err)
		}
	})
}

// A commit that took effect but reported an error, followed by the handler's release and the
// client's retry, leaves exactly one segment.
func TestCommitThatFailedLateStoresOneSegment(t *testing.T) {
	ctx := context.Background()
	eachFaultyBackend(t, func(t *testing.T, s *Store, fb *faultyBackend) {
		sid := NewID("s")
		startSessions(t, s, sid)
		nonce, _ := s.IssueNonce(ctx, sid)
		pid := "0192f4a1-7b3c-7e2d-9a10-000000000006"
		if c, err := s.ClaimPayload(ctx, sid, pid, nonce, true); err != nil || c != Claimed {
			t.Fatalf("claim: %v %v", c, err)
		}
		fb.failAfterSwap = true
		if err := s.CommitSegment(ctx, sid, Segment{PayloadID: pid, Nonce: nonce}); err == nil {
			t.Fatal("commit reported no error")
		}
		if err := s.ReleasePayload(ctx, sid, pid); err != nil {
			t.Fatal(err)
		}
		if c, _ := s.ClaimPayload(ctx, sid, pid, nonce, true); c != Duplicate {
			t.Errorf("retry: %v, want duplicate", c)
		}
		if segs, _ := s.Segments(ctx, sid); len(segs) != 1 {
			t.Errorf("segments = %d, want 1", len(segs))
		}

		// A commit after its claim was released appends nothing.
		n2, _ := s.IssueNonce(ctx, sid)
		p2 := "0192f4a1-7b3c-7e2d-9a10-000000000007"
		if c, _ := s.ClaimPayload(ctx, sid, p2, n2, true); c != Claimed {
			t.Fatalf("claim p2: %v", c)
		}
		if err := s.ReleasePayload(ctx, sid, p2); err != nil {
			t.Fatal(err)
		}
		if err := s.CommitSegment(ctx, sid, Segment{PayloadID: p2, Nonce: n2}); !errors.Is(err, ErrClaimLost) {
			t.Errorf("commit after release: %v", err)
		}
		if segs, _ := s.Segments(ctx, sid); len(segs) != 1 {
			t.Errorf("segments = %d, want 1", len(segs))
		}
	})
}

// Two server processes on one Redis append to the feed concurrently while a worker follows it:
// the worker sees every item exactly once, in sequence order.
func TestFeedSharedByProcesses(t *testing.T) {
	ctx := context.Background()
	mr := miniredis.RunT(t)
	clk := &clock{t: time.Date(2026, 12, 2, 23, 59, 50, 0, time.UTC)}
	newProcess := func(now func() time.Time) *Store {
		client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
		t.Cleanup(func() { client.Close() })
		return New(NewRedisBackend(client, "test:"), NewMemoryBlobs(), Options{Now: now})
	}
	a := newProcess(clk.Now)
	// Process B's clock runs 20 s ahead: near midnight its items land in the next day's list.
	b := newProcess(func() time.Time { return clk.Now().Add(20 * time.Second) })
	reader := newProcess(clk.Now)

	const each = 40
	var wg sync.WaitGroup
	for _, p := range []*Store{a, b} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range each {
				if err := p.AppendFeed(ctx, FeedItem{SID: fmt.Sprintf("s_%d", i), Type: FeedDeleted}); err != nil {
					t.Error(err)
					return
				}
			}
		}()
	}
	seen := map[int64]bool{}
	cursor, last := "", int64(0)
	deadline := time.Now().Add(10 * time.Second)
	for len(seen) < 2*each && time.Now().Before(deadline) {
		items, next, err := reader.Feed(ctx, cursor, 7)
		if err != nil {
			t.Fatal(err)
		}
		for _, it := range items {
			if seen[it.Seq] || it.Seq <= last {
				t.Fatalf("item %d delivered twice or out of order (after %d)", it.Seq, last)
			}
			seen[it.Seq], last = true, it.Seq
		}
		cursor = next
	}
	wg.Wait()
	items, _, err := reader.Feed(ctx, cursor, 1000)
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range items {
		seen[it.Seq] = true
	}
	for seq := int64(1); seq <= 2*each; seq++ {
		if !seen[seq] {
			t.Errorf("item %d was never delivered", seq)
		}
	}
}

// A damaged blob file is never returned as content (Get reports it), and storing or uploading the
// content again repairs it. Has and Size only stat the file: they cost the same for any size.
func TestFSBlobsRepairsDamagedFiles(t *testing.T) {
	ctx := context.Background()
	b, err := NewFSBlobs(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	content := []byte("evidence that must survive a power loss")
	d := Digest(content)
	damage := func(with []byte) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(b.path(d)), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(b.path(d), with, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, with := range [][]byte{{}, content[:9], bytes.Repeat([]byte("x"), len(content))} {
		damage(with)
		if _, err := b.Get(ctx, d); !errors.Is(err, ErrDigestMismatch) {
			t.Errorf("Get(damaged %q): %v, want ErrDigestMismatch", with, err)
		}
		if _, err := b.Put(ctx, content); err != nil {
			t.Fatal(err)
		}
		if got, err := b.Get(ctx, d); err != nil || !bytes.Equal(got, content) {
			t.Errorf("after Put: %q, %v", got, err)
		}
		damage(with)
		if _, err := b.PutStream(ctx, d, bytes.NewReader(content), 1<<20); err != nil {
			t.Fatal(err)
		}
		if got, err := b.Get(ctx, d); err != nil || !bytes.Equal(got, content) {
			t.Errorf("after PutStream: %q, %v", got, err)
		}
		if has, err := b.Has(ctx, d); !has || err != nil {
			t.Errorf("Has(repaired) = %v, %v", has, err)
		}
	}
}

// A probe records for an open nonce until ProbeWindow after its issue, and for LateObservationGrace
// longer, the time an observation received before the window ended may take to reach the store; a
// nonce a payload used admits for LateObservationGrace after its use (W4's probe.Gate, which asks
// ProbeNonce before ObserveNonce judges the observation's receive time).
func TestProbeNonceWindow(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s")
		startSessions(t, s, sid)
		fresh, _ := s.IssueNonce(ctx, sid)
		if got, ok, err := s.ProbeNonce(ctx, fresh); !ok || got != sid || err != nil {
			t.Fatalf("fresh nonce: %q %v %v", got, ok, err)
		}
		used, _ := s.IssueNonce(ctx, sid)
		storePayload(t, s, sid, "0192f4a1-7b3c-7e2d-9a10-000000000008", used)
		if got, ok, _ := s.ProbeNonce(ctx, used); !ok || got != sid {
			t.Error("a nonce just used refuses the late observations it may still take")
		}
		advance(LateObservationGrace + time.Second)
		if _, ok, _ := s.ProbeNonce(ctx, used); ok {
			t.Error("a consumed nonce admits probes after the grace")
		}
		advance(ProbeWindow - LateObservationGrace - time.Second + time.Second)
		if _, ok, _ := s.ProbeNonce(ctx, fresh); !ok {
			t.Error("an open nonce refuses observations within the grace after its window")
		}
		advance(LateObservationGrace)
		if _, ok, _ := s.ProbeNonce(ctx, fresh); ok {
			t.Error("a nonce admits probes after the probe window and its grace")
		}
		if _, ok, _ := s.NonceSession(ctx, fresh); !ok {
			t.Error("the nonce is still open for its payload")
		}
		if _, ok, _ := s.ProbeNonce(ctx, "n_never_issued"); ok {
			t.Error("an unknown nonce admits probes")
		}
	})
}

// One nonce takes a bounded number of observations, each of bounded size (W4's server-probes-1
// backstop).
func TestNonceObservationBudget(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		sid := NewID("s")
		nonce, _ := s.IssueNonce(ctx, sid)
		for i := 0; i < MaxNonceObservations; i++ {
			if err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")); err != nil {
				t.Fatalf("observation %d: %v", i+1, err)
			}
		}
		if err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")); !errors.Is(err, ErrNonceFull) {
			t.Errorf("observation past the budget: %v", err)
		}
		other, _ := s.IssueNonce(ctx, sid)
		big := Observation{Kind: ObservationDNS, Data: json.RawMessage(`{"x":"` + strings.Repeat("a", MaxObservationBytes) + `"}`)}
		if err := s.ObserveNonce(ctx, other, big); !errors.Is(err, ErrNonceFull) {
			t.Errorf("an oversized observation: %v", err)
		}
	})
}
