package dnsauth

import (
	"context"
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

const (
	// A mark whose write failed is tried again markFirstRetry later, then after twice as long each
	// time up to markMaxRetry, until probe.DefaultProbeWindow after the first try or, once the
	// nonce has closed, for markGrace: the store takes late observations for 10 s after that
	// (W3), so markMaxRetry is well under it. A try lasts at most markTimeout.
	markFirstRetry = time.Second
	markMaxRetry   = 5 * time.Second
	markGrace      = 10 * time.Second
	markTimeout    = time.Second
	// maxMarkRetries bounds the marks that wait for another try, so that a failing store brings
	// no more than that many tries at a time.
	maxMarkRetries = 4096
)

// Refused is the data of a "dns" observation with type "refused", the mark of a probe whose
// records are incomplete: the server answered at least one query for the probe without recording
// it, because the page nonce or its session was over a query budget, because the query came from
// more resolver networks than the store records a nonce's queries from (maxResolverNetworks), or
// because the store failed. Someone who sees the probe name before the resolver's query gets here
// can use up the budget or the networks first, and then only its own queries are recorded; with a
// mark, the analysis concludes nothing about the resolver. Every server that leaves a query
// unrecorded marks the nonce once; a mark joins no series, so it has no seq.
type Refused struct {
	Type     string `json:"type"`
	Instance string `json:"instance"`
	// Name is the probe's host name, the one the page loaded (ProbeHost), whatever name the query
	// asked for.
	Name string `json:"name"`
}

// refusedMarks are the nonces this process has marked or is marking, so that a flood of unrecorded
// queries costs one mark per nonce. It holds a bounded number of nonces, the oldest giving way; a
// forgotten nonce may get another mark. It also counts the marks that wait for another try.
type refusedMarks struct {
	mu      sync.Mutex
	nonces  *probe.Bounded[string, struct{}, struct{}]
	waiting int
	warned  time.Time // when the limit of waiting marks was last logged
}

func newRefusedMarks(max int) *refusedMarks {
	if max <= 0 {
		max = probe.DefaultMaxNonces
	}
	return &refusedMarks{nonces: probe.NewBounded[string, struct{}, struct{}](max, 0)}
}

// claim reports whether to mark nonce, and notes that it is being marked.
func (m *refusedMarks) claim(nonce string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.nonces.Get(nonce); ok {
		return false
	}
	m.nonces.Add(nonce, struct{}{}, struct{}{})
	return true
}

// wait reports whether a mark may wait for another try, and counts it; done ends its wait. When
// it may not, warn reports whether to log that, at most every 10 s.
func (m *refusedMarks) wait(now time.Time) (ok, warn bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.waiting < maxMarkRetries {
		m.waiting++
		return true, false
	}
	if now.Sub(m.warned) < 10*time.Second {
		return false, false
	}
	m.warned = now
	return false, true
}

func (m *refusedMarks) done() {
	m.mu.Lock()
	m.waiting--
	m.mu.Unlock()
}

// markRefused marks a nonce whose query, made at at, was answered but not recorded, once per nonce
// and process.
func (s *Server) markRefused(nonce string, at time.Time) {
	if s.refused.claim(nonce) {
		s.mark(nonce, at, time.Now().Add(probe.DefaultProbeWindow), s.markDelay)
	}
}

// mark writes the nonce's mark, and when the store fails, tries again after delay and then less
// and less often, until the time until or until the nonce takes no more evidence.
func (s *Server) mark(nonce string, at, until time.Time, delay time.Duration) {
	err := s.writeMark(nonce, at)
	if err == nil || s.isClosed() {
		return
	}
	s.log.Debug("dnsauth: mark a probe's unrecorded queries", "instance", s.cfg.Instance, "err", err)
	now := time.Now()
	if until = s.markUntil(nonce, now, until); !now.Before(until) {
		s.log.Warn("dnsauth: a probe's unrecorded queries stay unmarked", "instance", s.cfg.Instance, "err", err)
		return
	}
	ok, warn := s.refused.wait(now)
	if warn {
		s.log.Warn("dnsauth: too many probes with unrecorded queries wait for the store; some stay unmarked", "instance", s.cfg.Instance, "waiting", maxMarkRetries)
	}
	if !ok {
		return
	}
	time.AfterFunc(delay, func() {
		s.refused.done()
		if !s.isClosed() {
			s.mark(nonce, at, until, min(2*delay, markMaxRetry))
		}
	})
}

// markUntil returns when to give up on the nonce's mark: at until, or markGrace from now when the
// nonce has closed, if that is sooner.
func (s *Server) markUntil(nonce string, now, until time.Time) time.Time {
	ctx, cancel := context.WithTimeout(context.Background(), markTimeout)
	defer cancel()
	_, open, err := s.rec.NonceSession(ctx, nonce)
	if grace := now.Add(markGrace); err == nil && !open && grace.Before(until) {
		return grace
	}
	return until
}

// writeMark tries once to write the nonce's mark, outside the gate's budgets.
func (s *Server) writeMark(nonce string, at time.Time) error {
	host, ok := s.ProbeHost(nonce)
	if !ok {
		return nil // never for a nonce the gate admits
	}
	obs, err := probe.Observe(probe.KindDNS, probe.SignalDNS, at, "", nonce, Refused{Type: "refused", Instance: s.cfg.Instance, Name: host})
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), markTimeout)
	defer cancel()
	return s.rec.ObserveNonce(ctx, nonce, obs)
}
