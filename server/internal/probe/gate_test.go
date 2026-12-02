package probe

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// plainRecorder hides MemoryRecorder's ProbeNonce: a store.Recorder that cannot judge nonces.
type plainRecorder struct{ store.Recorder }

// countingRecorder counts ProbeNonce calls and can stall them or answer Allow.
type countingRecorder struct {
	*MemoryRecorder
	calls atomic.Int64
	stall time.Duration
	allow func() bool
}

func (c *countingRecorder) ProbeNonce(ctx context.Context, nonce string) (string, bool, error) {
	c.calls.Add(1)
	if c.stall > 0 {
		select {
		case <-time.After(c.stall):
		case <-ctx.Done():
			return "", false, ctx.Err()
		}
	}
	return c.MemoryRecorder.ProbeNonce(ctx, nonce)
}

type allowingRecorder struct {
	*countingRecorder
}

func (a allowingRecorder) Allow(context.Context, string, string, int, time.Duration) (bool, error) {
	return a.allow(), nil
}

func obsOf(t *testing.T, nonce string, size int) store.Observation {
	t.Helper()
	obs, err := Observe(KindDNS, SignalDNS, time.Unix(1000, 0), "", nonce, map[string]string{"pad": strings.Repeat("x", size)})
	if err != nil {
		t.Fatal(err)
	}
	return obs
}

func TestGateNeedsProbeNonce(t *testing.T) {
	if _, err := NewGate(plainRecorder{NewMemoryRecorder()}, GateConfig{Module: "m", Budget: Budget{1, 1}, Session: Budget{1 << 20, 1 << 30}}); !errors.Is(err, ErrNoProbeNonce) {
		t.Fatalf("err = %v", err)
	}
	if _, err := NewGate(NewMemoryRecorder(), GateConfig{Module: "m"}); err == nil {
		t.Fatal("accepted a zero budget")
	}
}

// Probe evidence is accepted only for nonces issued within the window and not yet consumed: a
// nonce copied out of a bundle (consumed) or an old one cannot add evidence.
func TestGateAdmitsOnlyFreshUnconsumedNonces(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	clock := func() time.Time { return now }
	mem := NewMemoryRecorder()
	mem.Now = clock
	rec := &countingRecorder{MemoryRecorder: mem}
	g, err := NewGate(rec, GateConfig{Module: "m", Budget: Budget{8, 1 << 20}, Session: Budget{1 << 20, 1 << 30}, CacheTTL: 5 * time.Second, Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	fresh, used, old := store.NewID("n"), store.NewID("n"), store.NewID("n")
	mem.AddNonce(old, "s1")
	now = now.Add(DefaultProbeWindow + time.Second)
	mem.AddNonce(fresh, "s1")
	mem.AddNonce(used, "s2")
	mem.ConsumeNonce(used)

	if !g.Admit(ctx, fresh) {
		t.Error("fresh nonce refused")
	}
	if g.Admit(ctx, used) {
		t.Error("consumed nonce admitted")
	}
	if g.Admit(ctx, old) {
		t.Error("nonce past the probe window admitted")
	}
	if g.Admit(ctx, store.NewID("n")) {
		t.Error("unknown nonce admitted")
	}
	calls := rec.calls.Load()
	if g.Admit(ctx, "not a nonce") || rec.calls.Load() != calls {
		t.Error("malformed nonce reached the store")
	}
	// Verdicts are cached for CacheTTL, then asked again: consuming the fresh nonce closes it.
	if !g.Admit(ctx, fresh) || rec.calls.Load() != calls {
		t.Error("cached verdict not used")
	}
	mem.ConsumeNonce(fresh)
	now = now.Add(6 * time.Second)
	if g.Admit(ctx, fresh) {
		t.Error("nonce still admitted after it was consumed and the cache expired")
	}
}

func TestGateBudgetsEachNonce(t *testing.T) {
	mem := NewMemoryRecorder()
	g, err := NewGate(mem, GateConfig{Module: "m", Budget: Budget{Records: 3, Bytes: 2000}, Session: Budget{1 << 20, 1 << 30}})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	a, b := store.NewID("n"), store.NewID("n")
	mem.AddNonce(a, "s1")
	mem.AddNonce(b, "s2")
	for i := range 10 {
		g.Record(ctx, a, obsOf(t, a, 10))
		_ = i
	}
	if n := len(mem.ByNonce(a)); n != 3 {
		t.Fatalf("recorded %d observations for one nonce, want the budget of 3", n)
	}
	// Bytes count too: one large record spends the byte budget.
	if !g.Record(ctx, b, obsOf(t, b, 1500)) || g.Record(ctx, b, obsOf(t, b, 600)) {
		t.Fatal("byte budget not applied")
	}
	if g.Dropped() != 8 {
		t.Fatalf("dropped %d, want 8", g.Dropped())
	}
	var data map[string]string
	if err := json.Unmarshal(mem.ByNonce(b)[0].Data, &data); err != nil || len(data["pad"]) != 1500 {
		t.Fatal("recorded observation changed")
	}
}

// With a store that offers Allow, the budget also holds across processes.
func TestGateUsesStoreAllow(t *testing.T) {
	var allowed atomic.Bool
	rec := allowingRecorder{&countingRecorder{MemoryRecorder: NewMemoryRecorder(), allow: allowed.Load}}
	g, err := NewGate(rec, GateConfig{Module: "m", Budget: Budget{10, 1 << 20}, Session: Budget{1 << 20, 1 << 30}})
	if err != nil {
		t.Fatal(err)
	}
	n := store.NewID("n")
	rec.AddNonce(n, "s")
	if g.Record(context.Background(), n, obsOf(t, n, 1)) {
		t.Fatal("recorded although the store's Allow refused")
	}
	allowed.Store(true)
	if !g.Record(context.Background(), n, obsOf(t, n, 1)) {
		t.Fatal("not recorded although the store allowed it")
	}
}

// A slow store refuses the nonce after Timeout instead of holding the probe.
func TestGateBoundsStoreLatency(t *testing.T) {
	mem := NewMemoryRecorder()
	rec := &countingRecorder{MemoryRecorder: mem, stall: time.Minute}
	g, err := NewGate(rec, GateConfig{Module: "m", Budget: Budget{1, 1}, Session: Budget{1 << 20, 1 << 30}, Timeout: 50 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	n := store.NewID("n")
	mem.AddNonce(n, "s")
	start := time.Now()
	if g.Admit(context.Background(), n) {
		t.Fatal("admitted without an answer")
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("Admit waited %v", d)
	}
}

// closingRecorder refuses observations for consumed nonces, as W3's store does with
// store.ErrNonceClosed, and can fail for other reasons.
type closingRecorder struct {
	*MemoryRecorder
	fail error
}

var errClosed = errors.New("store: the nonce is unknown, expired or used by a payload")

func (c *closingRecorder) ObserveNonce(ctx context.Context, nonce string, obs store.Observation) error {
	if c.fail != nil {
		return c.fail
	}
	if _, open, _ := c.ProbeNonce(ctx, nonce); !open {
		return errClosed
	}
	return c.MemoryRecorder.ObserveNonce(ctx, nonce, obs)
}

// A payload can consume the nonce between Admit and the write; the store's refusal is then a
// quiet drop that also closes the cached verdict, not a failure.
func TestGateTreatsAClosedNonceAsARefusal(t *testing.T) {
	mem := NewMemoryRecorder()
	rec := &closingRecorder{MemoryRecorder: mem}
	g, err := NewGate(rec, GateConfig{Module: "m", Budget: Budget{10, 1 << 20}, Session: Budget{1 << 20, 1 << 30}})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	n := store.NewID("n")
	mem.AddNonce(n, "s")
	if !g.Admit(ctx, n) || !g.Record(ctx, n, obsOf(t, n, 1)) {
		t.Fatal("open nonce refused")
	}
	mem.ConsumeNonce(n) // the payload arrives; the gate still has an admitting verdict cached
	if !g.Admit(ctx, n) {
		t.Fatal("cached verdict not used")
	}
	if g.Record(ctx, n, obsOf(t, n, 1)) || g.Dropped() != 1 {
		t.Fatalf("closed nonce: dropped %d", g.Dropped())
	}
	if g.Admit(ctx, n) {
		t.Fatal("the refusal did not close the cached verdict")
	}
	// Other store errors are failures: not counted as refusals.
	m := store.NewID("n")
	mem.AddNonce(m, "s")
	rec.fail = errors.New("store down")
	if g.Record(ctx, m, obsOf(t, m, 1)) || g.Dropped() != 1 || !g.Admit(ctx, m) {
		t.Fatalf("store failure handled as a refusal: dropped %d", g.Dropped())
	}
}

// Every call to the session endpoint gives a session another admitted nonce with a budget of its
// own, so per-nonce budgets alone let one session grow without bound (50 nonces stored 4.8 MB in
// review). The session budget caps all of a session's nonces together.
func TestGateBudgetsEachSession(t *testing.T) {
	mem := NewMemoryRecorder()
	g, err := NewGate(mem, GateConfig{Module: "m", Budget: Budget{10, 1 << 20}, Session: Budget{25, 1 << 20}})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	recorded := 0
	for range 50 {
		n := store.NewID("n")
		mem.AddNonce(n, "one-session")
		for range 20 {
			if g.Record(ctx, n, obsOf(t, n, 10)) {
				recorded++
			}
		}
	}
	if recorded != 25 || len(mem.Session("one-session")) != 25 {
		t.Fatalf("one session recorded %d observations (%d stored), want its budget of 25", recorded, len(mem.Session("one-session")))
	}
	// Another session has its own budget.
	n := store.NewID("n")
	mem.AddNonce(n, "other")
	if !g.Record(ctx, n, obsOf(t, n, 10)) {
		t.Fatal("another session refused")
	}
}

// Usage used to sit in an evicting table: after 65536 other nonces, a spent nonce got a fresh
// budget. Now a full table refuses new nonces instead, until old entries expire, and spent
// budgets stay spent.
func TestGateUsageSurvivesChurn(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	clock := func() time.Time { return now }
	mem := NewMemoryRecorder()
	mem.Now = clock
	g, err := NewGate(mem, GateConfig{Module: "m", Budget: Budget{2, 1 << 20}, Session: Budget{1 << 20, 1 << 30}, MaxNonces: 8, Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	spent := store.NewID("n")
	mem.AddNonce(spent, "s")
	g.Record(ctx, spent, obsOf(t, spent, 1))
	g.Record(ctx, spent, obsOf(t, spent, 1))
	others := 0
	for range 100 {
		n := store.NewID("n")
		mem.AddNonce(n, "s")
		if g.Record(ctx, n, obsOf(t, n, 1)) {
			others++
		}
	}
	if others != 7 {
		t.Fatalf("%d other nonces recorded into a table of 8, want 7", others)
	}
	if g.Record(ctx, spent, obsOf(t, spent, 1)) || len(mem.ByNonce(spent)) != 2 {
		t.Fatalf("the spent nonce got a new budget: %d records", len(mem.ByNonce(spent)))
	}
	// Once the probe window has passed, the entries expire and new nonces fit again.
	now = now.Add(DefaultProbeWindow + time.Minute)
	n := store.NewID("n")
	mem.AddNonce(n, "s")
	if !g.Record(ctx, n, obsOf(t, n, 1)) {
		t.Fatal("no room after the old entries expired")
	}
}
