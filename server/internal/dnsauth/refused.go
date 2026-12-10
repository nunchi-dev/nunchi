package dnsauth

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// seriesRefused is the evidence store's series of a nonce's refusal mark (Refused). It takes one
// distinct value, and every mark brings a new one, so the store takes one mark per nonce, whatever
// instance writes it and across restarts.
const seriesRefused = "dns-refused"

// A process tries again to mark a nonce markRetry after a failed try, and a try lasts at most
// markTimeout.
const (
	markRetry   = 10 * time.Second
	markTimeout = time.Second
)

// Refused is the data of a "dns" observation with type "refused", the mark of a probe whose
// records are incomplete: the server answered at least one query for the probe without recording
// it, because the page nonce or its session was over a query budget, because the query came from
// more resolver networks than the store records a nonce's queries from (maxResolverNetworks), or
// because the store failed. Someone who sees the probe name before the resolver's query gets here
// can use up the budget or the networks first, and then only its own queries are recorded; with
// the mark, the analysis concludes nothing about the resolver. A nonce gets one mark at most.
type Refused struct {
	Type     string `json:"type"`
	Instance string `json:"instance"`
	// Name is the probe's host name, the one the page loaded (ProbeHost), whatever name the query
	// asked for.
	Name string `json:"name"`
}

// refusedMarks remembers the nonces this process marked, and those it tried to mark less than
// markRetry ago, so that a flood of unrecorded queries costs one store call per nonce. It holds a
// bounded number of nonces, the oldest giving way; a forgotten nonce costs one more call, which the
// store refuses.
type refusedMarks struct {
	mu     sync.Mutex
	nonces *probe.Bounded[string, struct{}, time.Time] // zero: marked; else when it was tried
}

func newRefusedMarks(max int) *refusedMarks {
	if max <= 0 {
		max = probe.DefaultMaxNonces
	}
	return &refusedMarks{nonces: probe.NewBounded[string, struct{}, time.Time](max, 0)}
}

// claim reports whether to mark nonce now, and notes the try.
func (m *refusedMarks) claim(nonce string, now time.Time) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	tried, ok := m.nonces.Get(nonce)
	if ok && (tried.IsZero() || now.Sub(tried) < markRetry) {
		return false
	}
	if !m.nonces.Set(nonce, now) {
		m.nonces.Add(nonce, struct{}{}, now)
	}
	return true
}

// done notes that nonce is marked.
func (m *refusedMarks) done(nonce string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.nonces.Set(nonce, time.Time{}) {
		m.nonces.Add(nonce, struct{}{}, time.Time{})
	}
}

// markRefused stores the mark of a nonce whose query, made at at, was answered but not recorded.
func (s *Server) markRefused(nonce string, at time.Time) {
	if !s.refused.claim(nonce, s.cfg.Now()) {
		return
	}
	host, ok := s.ProbeHost(nonce)
	if !ok {
		return // never for a nonce the gate admits
	}
	obs, err := probe.Observe(probe.KindDNS, probe.SignalDNS, at, "", nonce, Refused{Type: "refused", Instance: s.cfg.Instance, Name: host})
	if err != nil {
		s.log.Error("dnsauth: mark a probe's unrecorded queries", "instance", s.cfg.Instance, "err", err)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), markTimeout)
	defer cancel()
	// The new value takes the series' only place, or finds it taken (W3's error once #41 is on
	// main, until then an error like any other).
	switch err := s.series.ObserveNonceSeries(ctx, nonce, obs, seriesRefused, store.NewID("r"), 1); {
	case err == nil, errors.Is(err, probe.ErrSeriesFull):
		s.refused.done(nonce)
	default: // the nonce closed, or the store failed
		s.log.Debug("dnsauth: mark a probe's unrecorded queries", "instance", s.cfg.Instance, "err", err)
	}
}
