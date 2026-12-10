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

// The store keeps the mark to one per nonce for every instance and across restarts: each server
// here refuses the resolver's query on its own (the observer used up its budget) and tries to
// mark the nonce, as a server does that has not marked it before.
func TestRefusalMarkIsOnePerNonce(t *testing.T) {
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
	}
	// All three servers have tried by now: each query is settled after its record or refusal,
	// and the mark follows a refusal at once.
	time.Sleep(100 * time.Millisecond)
	f.marks(t, 1)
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

// failingMarks is a store that fails the first mark write.
type failingMarks struct {
	*probe.MemoryRecorder
	failed atomic.Bool
}

func (r *failingMarks) ObserveNonceSeries(ctx context.Context, nonce string, obs store.Observation, series, distinct string, maxDistinct int) error {
	if series == seriesRefused && r.failed.CompareAndSwap(false, true) {
		return errors.New("store down")
	}
	return r.MemoryRecorder.ObserveNonceSeries(ctx, nonce, obs, series, distinct, maxDistinct)
}

// A mark whose write failed is written again markRetry later, at the next refused query.
func TestRefusalMarkRetriesAFailedWrite(t *testing.T) {
	f := newSeriesFixture(t, Config{Budget: probe.Budget{Records: 1, Bytes: 1 << 20}}, "ns1")
	var clock atomic.Int64
	clock.Store(time.Now().UnixNano())
	srv, err := New(Config{Instance: "ns1", Zone: zone, Key: testKey, Budget: probe.Budget{Records: 1, Bytes: 1 << 20}, A: f.srvs[0].cfg.A,
		Now: func() time.Time { return time.Unix(0, clock.Load()) }}, &failingMarks{MemoryRecorder: f.rec})
	if err != nil {
		t.Fatal(err)
	}
	f.srvs = []*Server{srv}
	f.ask(t, 0, "198.51.100.7:5353")
	f.ask(t, 0, resolver) // refused; its mark fails
	f.ask(t, 0, resolver) // within markRetry: no second try
	time.Sleep(50 * time.Millisecond)
	f.marks(t, 0)
	clock.Add(int64(markRetry))
	f.ask(t, 0, resolver)
	f.marks(t, 1)
}
