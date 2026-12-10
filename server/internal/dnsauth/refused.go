package dnsauth

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

const (
	// A mark that the store did not take is tried markTries times in all, over about 30 s: the
	// pauses start at markFirstRetry and double up to markMaxRetry. A try lasts at most
	// markTimeout. The pauses stay so short that a try meets the store's grace for late
	// observations (store.LateObservationGrace) however a payload that closes the nonce falls.
	markTries      = 6
	markFirstRetry = 2 * time.Second
	markMaxRetry   = 8 * time.Second
	markTimeout    = time.Second
	// maxMarkRetries bounds the marks that wait for another try, so that a failing store brings
	// no more than that many tries at a time.
	maxMarkRetries = 4096
	// markLogEvery spaces the log lines about marks given up.
	markLogEvery = 10 * time.Second
)

// Refused is the data of a "dns" observation with type "refused", the mark of a probe whose
// records are incomplete: the server answered at least one query for the probe without recording
// it, because the page nonce or its session was over a query budget, because the query came from
// more resolver networks than the store records a nonce's queries from (maxResolverNetworks), or
// because the store failed. Someone who sees the probe name before the resolver's query gets here
// can use up the budget or the networks first, and then only its own queries are recorded; with a
// mark, the analysis concludes nothing about the resolver. Every server that leaves a query
// unrecorded marks the nonce; a mark joins no series, so it has no seq.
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
	lost    int       // marks given up since the last log line
	logged  time.Time // when that was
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

// wait reports whether a mark may wait for another try, and counts it; done ends its wait.
func (m *refusedMarks) wait() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.waiting >= maxMarkRetries {
		return false
	}
	m.waiting++
	return true
}

func (m *refusedMarks) done() {
	m.mu.Lock()
	m.waiting--
	m.mu.Unlock()
}

// giveUp releases the claim on nonce, so that the next query to go unrecorded marks it. At most
// every markLogEvery it returns how many marks were given up, to log, and otherwise 0.
func (m *refusedMarks) giveUp(nonce string, now time.Time) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.nonces.Delete(nonce)
	m.lost++
	if now.Sub(m.logged) < markLogEvery {
		return 0
	}
	n := m.lost
	m.lost, m.logged = 0, now
	return n
}

// markRefused marks a nonce whose query, made at at, was answered but not recorded, once per nonce
// and process unless the mark is given up.
func (s *Server) markRefused(nonce string, at time.Time) {
	if s.refused.claim(nonce) {
		s.mark(nonce, at, 1, s.markDelay)
	}
}

// mark makes the given try, from 1, to write the nonce's mark. After a failure it tries again
// after delay, until markTries.
func (s *Server) mark(nonce string, at time.Time, try int, delay time.Duration) {
	err := s.writeMark(nonce, at)
	if err == nil || s.isClosed() {
		return
	}
	s.log.Debug("dnsauth: mark a probe's unrecorded queries", "instance", s.cfg.Instance, "try", try, "err", err)
	for _, final := range []error{store.ErrNonceClosed, store.ErrNonceFull, store.ErrSessionFull} {
		if errors.Is(err, final) {
			// No more evidence, or over a limit of the store, which counts it in the bundle. The
			// claim stays, so the nonce costs no further tries.
			return
		}
	}
	if try >= markTries || !s.refused.wait() {
		if n := s.refused.giveUp(nonce, time.Now()); n > 0 {
			s.log.Warn("dnsauth: the store takes no mark of probes with unrecorded queries", "instance", s.cfg.Instance, "marks", n, "err", err)
		}
		return
	}
	time.AfterFunc(delay, func() {
		s.refused.done()
		if !s.isClosed() {
			s.mark(nonce, at, try+1, min(2*delay, markMaxRetry))
		}
	})
}

// writeMark tries once to write the nonce's mark, outside the gate's budgets, if the nonce may
// still add evidence.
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
	if _, ok, err := s.rec.ProbeNonce(ctx, nonce); err != nil {
		return err
	} else if !ok {
		return store.ErrNonceClosed
	}
	return s.rec.ObserveNonce(ctx, nonce, obs)
}
