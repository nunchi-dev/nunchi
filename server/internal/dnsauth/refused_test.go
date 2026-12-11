package dnsauth

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/miekg/dns"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Review round 5, server-probes-2 (C): an observer that sees the probe name before the resolver's
// query gets here can use up what a nonce's queries may take with its own queries, all from one
// operator's networks (a spoofed source address may be any). The resolver's queries are answered
// and not recorded, and the bundle shows the observer's operator only. Each way leaves a refusal
// mark, with which the analysis concludes nothing.
const resolver = "192.0.2.53:5353"

// The observer's queries use up the nonce's query budget.
func TestObserverUsingUpTheQueryBudgetLeavesAMark(t *testing.T) {
	f := newSeriesFixture(t, Config{Budget: probe.Budget{Records: 3, Bytes: 1 << 20}}, "ns1")
	for range 3 {
		f.ask(t, 0, "198.51.100.7:5353")
	}
	f.marks(t, 0) // nothing refused yet
	f.ask(t, 0, resolver)
	f.marks(t, 1)
	queries := f.queries(t)
	if len(queries) != 3 || len(networksOf(t, queries)) != 1 {
		t.Fatalf("recorded %d queries from %d networks", len(queries), len(networksOf(t, queries)))
	}
	// Later refusals add no second mark.
	f.ask(t, 0, resolver)
	f.ask(t, 0, "198.51.100.7:5353")
	f.marks(t, 1)
}

// Queries from spoofed sources in eight networks, all of one operator, fill the networks that a
// nonce's queries are recorded from.
func TestObserverFillingTheNetworksLeavesAMark(t *testing.T) {
	f := newSeriesFixture(t, Config{}, "ns1")
	for i := range maxResolverNetworks {
		f.ask(t, 0, fmt.Sprintf("203.0.%d.7:5353", i))
	}
	f.marks(t, 0)
	f.ask(t, 0, resolver)
	f.marks(t, 1)
	for _, q := range f.queries(t) {
		if q.Resolver == resolver {
			t.Fatal("the query from a ninth network was recorded")
		}
	}
}

// Queries for another page's probe name use up the query budget of the visitor's session, and
// the next page's queries are refused for it.
func TestObserverUsingUpTheSessionBudgetLeavesAMark(t *testing.T) {
	f := newSeriesFixture(t, Config{SessionBudget: probe.Budget{Records: 2, Bytes: 1 << 20}}, "ns1")
	other := store.NewID("n")
	f.rec.AddNonce(other, "sid")
	host, _ := f.srvs[0].ProbeHost(other)
	for range 2 {
		askFrom(t, f.srvs[0], "198.51.100.7:5353", host+".")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := f.rec.WaitFor(ctx, func() bool { return len(f.rec.ByNonce(other)) == 2 }); err != nil {
		t.Fatal("the other page's queries were not recorded")
	}
	f.ask(t, 0, resolver)
	f.marks(t, 1)
	if n := len(f.queries(t)); n != 0 {
		t.Fatalf("recorded %d queries over the session budget", n)
	}
}

// Every server marks a nonce once: each here refuses the resolver's query on its own, since the
// observer used up its budget, and later refusals add no mark of the same server.
func TestEveryServerMarksANonceOnce(t *testing.T) {
	cfg := Config{Budget: probe.Budget{Records: 1, Bytes: 1 << 20}}
	f := newSeriesFixture(t, cfg, "ns1", "ns2")
	restarted, err := New(Config{Instance: "ns1", Zone: zone, Key: testKey, Budget: cfg.Budget, A: f.srvs[0].cfg.A}, f.rec)
	if err != nil {
		t.Fatal(err)
	}
	f.srvs = append(f.srvs, restarted)
	for i := range f.srvs {
		f.ask(t, i, "198.51.100.7:5353") // the observer's query uses up this server's budget
		f.ask(t, i, resolver)            // refused here
		f.ask(t, i, resolver)
	}
	f.marks(t, len(f.srvs))
}

// A query refused because the nonce closed, and a fetch refused for its own budget, leave no
// mark: neither hides a query of the visitor's resolver.
func TestRefusalMarkOnlyForUnrecordedQueries(t *testing.T) {
	f := newSeriesFixture(t, Config{FetchBudget: probe.Budget{Records: 1, Bytes: 1 << 20}}, "ns1")
	mux := http.NewServeMux()
	f.srvs[0].RegisterRoutes(mux)
	host, _ := f.srvs[0].ProbeHost(f.nonce)
	for range 3 {
		req := httptest.NewRequest(http.MethodGet, "http://x"+f.srvs[0].FetchTarget(f.nonce), nil)
		req.Host = host
		mux.ServeHTTP(httptest.NewRecorder(), req)
	}
	if _, dropped := f.srvs[0].Dropped(); dropped != 2 {
		t.Fatalf("dropped %d fetches, want 2", dropped)
	}
	f.rec.ConsumeNonce(f.nonce)
	if r := askFrom(t, f.srvs[0], resolver, f.name); r.Rcode != dns.RcodeNameError {
		t.Fatalf("a used nonce's name: rcode %d", r.Rcode)
	}
	time.Sleep(50 * time.Millisecond)
	f.marks(t, 0)
}

// flakyStore is a store whose mark writes fail failMarks times, and which cannot judge nonces
// while it is down.
type flakyStore struct {
	*probe.MemoryRecorder
	failMarks atomic.Int32
	down      atomic.Bool
}

func (r *flakyStore) ObserveNonce(ctx context.Context, nonce string, obs store.Observation) error {
	if recordType(obs) == "refused" && r.failMarks.Add(-1) >= 0 {
		return errors.New("store down")
	}
	return r.MemoryRecorder.ObserveNonce(ctx, nonce, obs)
}

func (r *flakyStore) ProbeNonce(ctx context.Context, nonce string) (string, bool, error) {
	if r.down.Load() {
		return "", false, errors.New("store down")
	}
	return r.MemoryRecorder.ProbeNonce(ctx, nonce)
}

// flakyFixture is a resolver probe name on one server over a flaky store.
func flakyFixture(t *testing.T, cfg Config) (*seriesFixture, *flakyStore) {
	t.Helper()
	f := newSeriesFixture(t, cfg, "ns1")
	st := &flakyStore{MemoryRecorder: f.rec}
	cfg.Instance, cfg.Zone, cfg.Key, cfg.A = "ns1", zone, testKey, f.srvs[0].cfg.A
	srv, err := New(cfg, st)
	if err != nil {
		t.Fatal(err)
	}
	srv.markDelay = 5 * time.Millisecond
	f.srvs = []*Server{srv}
	return f, st
}

// Review round 6, server-probes-r6-1: a mark whose write failed was lost, because it was tried
// again only at another refused query, which usually never comes. It is tried again by itself.
func TestRefusalMarkSurvivesFailedWrites(t *testing.T) {
	f, st := flakyFixture(t, Config{Budget: probe.Budget{Records: 1, Bytes: 1 << 20}})
	f.ask(t, 0, "198.51.100.7:5353")
	st.failMarks.Store(3)
	f.ask(t, 0, resolver) // refused; no query follows
	f.marks(t, 1)
	if left := st.failMarks.Load(); left > 0 {
		t.Fatalf("%d mark writes should have failed first", left)
	}
}

// A query whose nonce the store fails to judge is answered SERVFAIL, so the resolver asks again,
// and leaves a mark: it is not recorded, as if it had been refused.
func TestStoreFailureAtAdmissionLeavesAMark(t *testing.T) {
	f, st := flakyFixture(t, Config{})
	st.down.Store(true)
	st.failMarks.Store(2) // the store is down for the first tries to mark, too
	if r := askFrom(t, f.srvs[0], resolver, f.name); r.Rcode != dns.RcodeServerFailure {
		t.Fatalf("rcode %d while the store is down, want SERVFAIL", r.Rcode)
	}
	st.down.Store(false)
	f.marks(t, 1)
	f.ask(t, 0, resolver) // asked again, and recorded
	if n := len(f.queries(t)); n != 1 {
		t.Fatalf("recorded %d queries after the store came back", n)
	}
}

// markTriesOver waits until a mark, which is first tried once the query is answered, is tried no
// more, and returns how many tries failed of the failures st was given.
func (f *seriesFixture) markTriesOver(t *testing.T, st *flakyStore, failures int32) int32 {
	t.Helper()
	m := f.srvs[0].refused
	for deadline := time.Now().Add(3 * time.Second); ; time.Sleep(time.Millisecond) {
		m.mu.Lock()
		_, claimed := m.nonces.Get(f.nonce)
		waiting := m.waiting
		m.mu.Unlock()
		tries := failures - st.failMarks.Load()
		if tries > 0 && !claimed && waiting == 0 {
			return tries
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d tries, claimed %v, %d marks waiting", tries, claimed, waiting)
		}
	}
}

// Review round 7, server-probes-r7-2: a mark the store keeps refusing was tried about 120 times.
// It is tried markTries times and given up, and a later refused query marks the nonce.
func TestRefusalMarkIsGivenUp(t *testing.T) {
	f, st := flakyFixture(t, Config{Budget: probe.Budget{Records: 1, Bytes: 1 << 20}})
	f.ask(t, 0, "198.51.100.7:5353")
	st.failMarks.Store(100)
	f.ask(t, 0, resolver)
	if n := f.markTriesOver(t, st, 100); n != markTries {
		t.Fatalf("%d tries, want %d", n, markTries)
	}
	f.marks(t, 0)
	st.failMarks.Store(0)
	f.ask(t, 0, resolver)
	f.marks(t, 1)
}

// Review round 7, server-probes-r7-1: marks of nonces the store takes nothing for any more held
// the waiting places for the whole window. The store is asked before each try.
func TestMarkEndsWhenItsNonceCloses(t *testing.T) {
	f, st := flakyFixture(t, Config{})
	srv := f.srvs[0]
	st.failMarks.Store(100)
	srv.markDelay = 100 * time.Millisecond
	srv.markRefused(f.nonce, time.Now()) // fails, and waits
	f.rec.ConsumeNonce(f.nonce)
	waiting := func() int {
		srv.refused.mu.Lock()
		defer srv.refused.mu.Unlock()
		return srv.refused.waiting
	}
	if waiting() != 1 {
		t.Fatalf("%d marks wait, want 1", waiting())
	}
	for deadline := time.Now().Add(3 * time.Second); waiting() > 0; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the mark of a closed nonce still waits")
		}
	}
	time.Sleep(50 * time.Millisecond)
	if n := 100 - st.failMarks.Load(); n != 1 || waiting() != 0 {
		t.Fatalf("%d writes, %d waiting; want the first write only", n, waiting())
	}
	// Later queries cost no further tries.
	srv.markRefused(f.nonce, time.Now())
	if waiting() != 0 {
		t.Fatal("a closed nonce's mark waits again")
	}
}

// A mark that finds no waiting place is given up, and a later refused query marks the nonce.
func TestMarkWithoutAWaitingPlaceIsGivenUp(t *testing.T) {
	f, st := flakyFixture(t, Config{})
	srv := f.srvs[0]
	for range maxMarkRetries {
		if !srv.refused.wait() {
			t.Fatal("a mark within the limit may not wait")
		}
	}
	st.failMarks.Store(1)
	srv.markRefused(f.nonce, time.Now())
	f.marks(t, 0)
	if srv.refused.waiting != maxMarkRetries {
		t.Fatalf("%d marks wait, over the limit", srv.refused.waiting)
	}
	srv.markRefused(f.nonce, time.Now())
	f.marks(t, 1)
	srv.refused.done()
	if !srv.refused.wait() {
		t.Fatal("a mark may not wait after another ended")
	}
}

// Marks given up are logged at most every markLogEvery, with how many there were.
func TestMarksGivenUpAreLoggedRarely(t *testing.T) {
	m := newRefusedMarks(0)
	now := time.Now()
	for _, c := range []struct {
		after time.Duration
		want  int
	}{{0, 1}, {time.Second, 0}, {markLogEvery - 1, 0}, {markLogEvery, 3}} {
		if n := m.giveUp("n", now.Add(c.after)); n != c.want {
			t.Fatalf("after %v: %d to log, want %d", c.after, n, c.want)
		}
	}
}
