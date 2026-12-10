package probe

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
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

// writeRecorder counts the observations that reach the store and can make the store fail.
// MemoryRecorder itself refuses observations for closed nonces, as W3's store does with
// store.ErrNonceClosed.
type writeRecorder struct {
	*MemoryRecorder
	writes atomic.Int64
	fail   error
}

func (c *writeRecorder) ObserveNonce(ctx context.Context, nonce string, obs store.Observation) error {
	c.writes.Add(1)
	if c.fail != nil {
		return c.fail
	}
	return c.MemoryRecorder.ObserveNonce(ctx, nonce, obs)
}

// A payload can consume the nonce between Admit and the write; the store's refusal is then a
// quiet drop that also closes the cached verdict, not a failure.
func TestGateTreatsAClosedNonceAsARefusal(t *testing.T) {
	mem := NewMemoryRecorder()
	rec := &writeRecorder{MemoryRecorder: mem}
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
	if got := g.RecordOutcome(ctx, n, obsOf(t, n, 1)); got != Closed || g.Dropped() != 1 {
		t.Fatalf("closed nonce: outcome %v, dropped %d", got, g.Dropped())
	}
	if g.Admit(ctx, n) {
		t.Fatal("the refusal did not close the cached verdict")
	}
	// What was made at that time or later no longer reaches the store.
	writes := rec.writes.Load()
	if got := g.RecordOutcome(ctx, n, obsOf(t, n, 1)); got != Closed || rec.writes.Load() != writes {
		t.Fatalf("closed nonce asked the store again: outcome %v", got)
	}
	// Other store errors are failures: not counted as refusals.
	m := store.NewID("n")
	mem.AddNonce(m, "s")
	rec.fail = errors.New("store down")
	if got := g.RecordOutcome(ctx, m, obsOf(t, m, 1)); got != Failed || g.Dropped() != 2 || !g.Admit(ctx, m) {
		t.Fatalf("store failure handled as a refusal: outcome %v, dropped %d", got, g.Dropped())
	}
}

// W3's store takes an observation that was made before its nonce's payload arrived when it is
// written within a grace period after it (review round 2, server-probes-r2-1: a STUN record that
// waited for a writer). The gate resolves such a nonce, charges the observation to its session and
// passes it on; what was made after the close is refused, and after one refusal without asking.
func TestGatePassesLateObservationsToTheStore(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	clock := func() time.Time { return now }
	mem := NewMemoryRecorder()
	mem.Now, mem.Grace = clock, 10*time.Second
	rec := &writeRecorder{MemoryRecorder: mem}
	g, err := NewGate(rec, GateConfig{Module: "m", Budget: Budget{10, 1 << 20}, Session: Budget{3, 1 << 20}, CacheTTL: 5 * time.Second, Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	n := store.NewID("n")
	mem.AddNonce(n, "s")
	madeAt := func(at time.Time) store.Observation {
		obs := obsOf(t, n, 1)
		obs.At = at
		return obs
	}
	before := now.Add(time.Second) // a packet arrives while the nonce is open
	now = now.Add(2 * time.Second)
	mem.ConsumeNonce(n)           // the payload arrives
	after := now.Add(time.Second) // a straggler arrives
	now = now.Add(3 * time.Second)
	// The writes come 3 s after the payload; the gate has not seen the nonce before.
	if got := g.RecordOutcome(ctx, n, madeAt(before)); got != Recorded {
		t.Fatalf("observation made before the payload: outcome %v", got)
	}
	if got := g.RecordOutcome(ctx, n, madeAt(after)); got != Closed {
		t.Fatalf("observation made after the payload: outcome %v", got)
	}
	writes := rec.writes.Load()
	if got := g.RecordOutcome(ctx, n, madeAt(after.Add(time.Second))); got != Closed || rec.writes.Load() != writes {
		t.Fatalf("a later observation reached the store: outcome %v", got)
	}
	if g.Admit(ctx, n) {
		t.Fatal("a closed nonce is admitted for new observations")
	}
	// One refusal does not close the nonce for what was made earlier ...
	if got := g.RecordOutcome(ctx, n, madeAt(before)); got != Recorded {
		t.Fatalf("second observation made before the payload: outcome %v", got)
	}
	// ... and the session's budget (three records) counted all that reached the store.
	if got := g.RecordOutcome(ctx, n, madeAt(before)); got != Refused {
		t.Fatalf("late observations are not charged to the session: outcome %v", got)
	}
	// Once the grace period is over the store does not resolve the nonce, and nothing reaches it.
	now = now.Add(10 * time.Second)
	writes = rec.writes.Load()
	if got := g.RecordOutcome(ctx, n, madeAt(before)); got != Closed || rec.writes.Load() != writes {
		t.Fatalf("after the grace period: outcome %v", got)
	}
	if got := len(mem.ByNonce(n)); got != 2 {
		t.Fatalf("stored %d observations, want the two made before the payload", got)
	}
}

// The store takes at most MaxObservationBytes per observation. A larger one is dropped before it
// costs a budget or a store call, and a stream of them logs one line, not one each.
func TestGateRefusesObservationsOverTheStoreLimit(t *testing.T) {
	var logs bytes.Buffer
	mem := NewMemoryRecorder()
	rec := &writeRecorder{MemoryRecorder: mem}
	g, err := NewGate(rec, GateConfig{Module: "m", Budget: Budget{1, 1 << 20}, Session: Budget{1 << 20, 1 << 30}, Logger: slog.New(slog.NewTextHandler(&logs, nil))})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	n := store.NewID("n")
	mem.AddNonce(n, "s")
	for range 5 {
		if got := g.RecordOutcome(ctx, n, obsOf(t, n, MaxObservationBytes)); got != Refused {
			t.Fatalf("oversized observation: outcome %v", got)
		}
	}
	if rec.writes.Load() != 0 || g.Dropped() != 5 {
		t.Fatalf("oversized observations: %d reached the store, %d dropped", rec.writes.Load(), g.Dropped())
	}
	if lines := strings.Count(logs.String(), "over the store's size limit"); lines != 1 {
		t.Fatalf("%d log lines for five oversized observations:\n%s", lines, logs.String())
	}
	// The largest observation the store takes passes, and the budget of one record is still unspent.
	fits := obsOf(t, n, MaxObservationBytes-len(`{"pad":""}`))
	if len(fits.Data) != MaxObservationBytes {
		t.Fatalf("test observation has %d bytes", len(fits.Data))
	}
	if got := g.RecordOutcome(ctx, n, fits); got != Recorded {
		t.Fatalf("observation at the limit: outcome %v", got)
	}
}

// A failing store is logged once per interval with the number of failures, not once per probe:
// probes arrive at the rate their clients choose.
func TestGateLimitsItsFailureLogs(t *testing.T) {
	var logs bytes.Buffer
	now := time.Unix(1_000_000, 0)
	clock := func() time.Time { return now }
	mem := NewMemoryRecorder()
	mem.Now = clock
	rec := &writeRecorder{MemoryRecorder: mem, fail: errors.New("store down")}
	g, err := NewGate(rec, GateConfig{Module: "m", Budget: Budget{1000, 1 << 20}, Session: Budget{1 << 20, 1 << 30}, Now: clock, Logger: slog.New(slog.NewTextHandler(&logs, nil))})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	n := store.NewID("n")
	mem.AddNonce(n, "s")
	for range 100 {
		if got := g.RecordOutcome(ctx, n, obsOf(t, n, 1)); got != Failed {
			t.Fatalf("outcome %v", got)
		}
	}
	if lines := strings.Count(logs.String(), "probe: record observation"); lines != 1 {
		t.Fatalf("%d log lines for 100 failures", lines)
	}
	now = now.Add(logEvery)
	g.RecordOutcome(ctx, n, obsOf(t, n, 1))
	if out := logs.String(); strings.Count(out, "probe: record observation") != 2 || !strings.Contains(out, "count=100") {
		t.Fatalf("the next interval did not report the failures in between:\n%s", out)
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

// A full usage table makes room for new nonces and sessions. It used to refuse every new key
// until entries expired, so a flood of throwaway sessions switched recording off for every new
// visitor (review round 3). It now drops the least recently used entry with budget left, so a
// spent budget survives the churn.
func TestGateUsageTableMakesRoom(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	clock := func() time.Time { return now }
	mem := NewMemoryRecorder()
	mem.Now = clock
	g, err := NewGate(mem, GateConfig{Module: "m", Budget: Budget{2, 1 << 20}, Session: Budget{1 << 20, 1 << 30}, MaxNonces: 8, MaxSessions: 8, Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	spent := store.NewID("n")
	mem.AddNonce(spent, "spender")
	g.Record(ctx, spent, obsOf(t, spent, 1))
	g.Record(ctx, spent, obsOf(t, spent, 1))
	for i := range 100 { // throwaway sessions, one observation each
		n := store.NewID("n")
		mem.AddNonce(n, fmt.Sprintf("throwaway-%d", i))
		now = now.Add(time.Second)
		if !g.Record(ctx, n, obsOf(t, n, 1)) {
			t.Fatalf("throwaway session %d refused", i)
		}
	}
	visitor := store.NewID("n")
	mem.AddNonce(visitor, "visitor")
	for range 2 {
		if !g.Record(ctx, visitor, obsOf(t, visitor, 1)) {
			t.Fatal("a new visitor was refused after the churn")
		}
	}
	if g.Record(ctx, spent, obsOf(t, spent, 1)) || len(mem.ByNonce(spent)) != 2 {
		t.Fatalf("the spent nonce got a new budget: %d records", len(mem.ByNonce(spent)))
	}
	if g.nonceUse.Len() != 8 || g.sessUse.Len() != 8 {
		t.Fatalf("tables hold %d nonces and %d sessions, want 8 each", g.nonceUse.Len(), g.sessUse.Len())
	}
}

// When every entry is spent, a new key still gets in: the least recently used spent entry makes
// room. Its budget then starts again in this process; the store's Allow counters, when present,
// keep the record limits.
func TestGateUsageTableDropsSpentEntriesLast(t *testing.T) {
	mem := NewMemoryRecorder()
	g, err := NewGate(mem, GateConfig{Module: "m", Budget: Budget{1, 1 << 20}, Session: Budget{1 << 20, 1 << 30}, MaxNonces: 4})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	var nonces []string
	for range 4 {
		n := store.NewID("n")
		mem.AddNonce(n, "s")
		if !g.Record(ctx, n, obsOf(t, n, 1)) || g.Record(ctx, n, obsOf(t, n, 1)) {
			t.Fatal("a nonce did not spend its budget of one")
		}
		nonces = append(nonces, n)
	}
	n := store.NewID("n")
	mem.AddNonce(n, "s")
	if !g.Record(ctx, n, obsOf(t, n, 1)) {
		t.Fatal("a new nonce was refused by a table of spent entries")
	}
	if g.Record(ctx, nonces[1], obsOf(t, nonces[1], 1)) {
		t.Fatal("a spent nonce other than the least recently used one got a new budget")
	}
	if !g.Record(ctx, nonces[0], obsOf(t, nonces[0], 1)) {
		t.Fatal("the least recently used spent nonce was not the one dropped")
	}
}

// A session's usage counts for SessionTTL after the last observation it recorded. The table used
// to keep it until the table filled, so a long-lived session that spent a module's budget lost
// that module's evidence for the rest of its life (review round 3).
func TestGateSessionUsageExpires(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	clock := func() time.Time { return now }
	mem := NewMemoryRecorder()
	mem.Now = clock
	g, err := NewGate(mem, GateConfig{Module: "m", Budget: Budget{100, 1 << 20}, Session: Budget{25, 1 << 20}, Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	record := func() bool {
		n := store.NewID("n")
		mem.AddNonce(n, "long-lived")
		return g.Record(ctx, n, obsOf(t, n, 10))
	}
	for range 25 {
		if !record() {
			t.Fatal("refused within the session budget")
		}
	}
	if record() {
		t.Fatal("recorded past the session budget")
	}
	now = now.Add(59 * time.Minute)
	if record() {
		t.Fatal("the budget came back before SessionTTL had passed")
	}
	now = now.Add(2 * time.Minute) // 61 minutes after the last recorded observation
	for range 25 {
		if !record() {
			t.Fatal("the session budget did not come back after SessionTTL")
		}
	}
	if record() {
		t.Fatal("recorded past the renewed session budget")
	}
}

// failingJudge is a store that fails to judge nonces.
type failingJudge struct{ *MemoryRecorder }

func (failingJudge) ProbeNonce(context.Context, string) (string, bool, error) {
	return "", false, errors.New("store down")
}

// An observation whose nonce the store fails to judge fails; it is not one that the nonce
// refused, and a caller that answers for the nonce learns so.
func TestRecordOutcomeFailsWithTheStore(t *testing.T) {
	rec := NewMemoryRecorder()
	rec.AddNonce("n_1", "sid")
	g, err := NewGate(failingJudge{rec}, GateConfig{Module: "m", Budget: Budget{8, 1 << 20}, Session: Budget{1 << 20, 1 << 30}})
	if err != nil {
		t.Fatal(err)
	}
	if o := g.RecordOutcome(context.Background(), "n_1", store.Observation{Kind: KindDNS, Data: json.RawMessage(`{"a":1}`)}); o != Failed {
		t.Fatalf("outcome %v, want Failed", o)
	}
	if ok, err := g.Admitted(context.Background(), "n_1"); ok || err == nil {
		t.Fatalf("admitted %v, %v; want the store's error", ok, err)
	}
	if g.Admit(context.Background(), "n_1") || g.Dropped() != 0 {
		t.Fatalf("admitted, or %d counted as refused", g.Dropped())
	}
}
