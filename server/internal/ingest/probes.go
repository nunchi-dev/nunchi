package ingest

import (
	"context"
	"net/http"
	"slices"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// The active probes (STUN/TURN, resolver probe, CSS probes) are modules of nunchi-server. This
// file is what the ingest service has to do with them: the parameters in a plan, and the share of
// the server that the probes of one network may take.
//
// A module records what it receives in the evidence store, under the page nonce that came with
// it. The store binds that to the nonce's probe window, to its session's budgets and to the
// session's retention and deletion, as any other evidence. Those are limits of one nonce and of
// one session, and one network can start many sessions: what their observations add up to is
// bounded here, by the network that started them, whatever address a probe packet says that it
// comes from.

// signalICE is the one client signal that needs a probe of the server's.
const signalICE = "media.ice"

// Probes gives the parameters of the probes that a server runs (docs/specs/dedup.md, "Probe
// parameters"). A nil function is a probe that it does not run, which no plan mentions.
type Probes struct {
	// ICEServers returns the STUN and TURN servers for the page of a nonce, whose credentials
	// hold until expires.
	ICEServers func(nonce string, expires time.Time) ([]contract.ICEServer, error)
	// ResolverURL returns the URL that the page loads once, and whether the nonce has one.
	ResolverURL func(nonce string) (string, bool)
	// Stylesheet returns the path of the CSS probe stylesheet, relative to the URL of the plan
	// request.
	Stylesheet func(nonce string) string
}

// probing reports whether a nonce issued at a time can still take probe evidence.
func (s *Service) probing(issued time.Time) bool {
	return s.now().Before(issued.Add(store.ProbeWindow))
}

// addProbes adds the probe parameters of a page to its plan: the ICE servers when the plan
// collects media.ice, and the others when it is a full plan, which a session gets for its first
// run (the resolver and the CSS probes are collected once per session, as their stability says).
// A nonce whose probe window is over gets none, since nothing it sent would be recorded.
func (s *Service) addProbes(plan *contract.CollectionPlan, nonce string, issued time.Time) error {
	if !s.probing(issued) {
		return nil
	}
	var p contract.ProbeParameters
	probes := s.cfg.Probes
	if probes.ICEServers != nil && slices.Contains(plan.Collect, signalICE) {
		var err error
		if p.ICEServers, err = probes.ICEServers(nonce, issued.Add(store.ProbeWindow)); err != nil {
			return err
		}
	}
	if plan.Mode == "full" {
		if probes.ResolverURL != nil {
			p.ResolverProbeURL, _ = probes.ResolverURL(nonce)
		}
		if probes.Stylesheet != nil {
			p.CSSProbeStylesheetURL = probes.Stylesheet(nonce)
		}
	}
	if len(p.ICEServers) > 0 || p.ResolverProbeURL != "" || p.CSSProbeStylesheetURL != "" {
		plan.Probes = &p
	}
	return nil
}

// observationBytes is the least that an observation counts in Rates.ObservedPerPrefix: a small
// one takes about as much to keep besides.
const observationBytes = 512

// admitObservation reports whether a probe observation of a session is stored: whether the
// network that started the session is within Rates.ObservationsPerPrefix and ObservedPerPrefix.
// The store counts those that are not among the session's dropped ones (store.LimitObservations),
// so that no reader takes what is there for all that there was.
func (s *Service) admitObservation(ctx context.Context, sid string, size int64) bool {
	notes, err := s.st.SessionNotes(ctx, sid)
	if err != nil {
		s.log.Warn("rate limit check failed", "name", "observed-prefix", "err", err)
		return true
	}
	network := notes[notePrefix]
	if network == "" { // a replayed session, or one of a lab
		return true
	}
	if !s.networks.observe(network) {
		return false
	}
	ok, err := s.st.AllowN(ctx, "observed-prefix", network, max(size, observationBytes), s.cfg.Rates.ObservedPerPrefix, s.cfg.Rates.StoredWindow)
	if err != nil {
		s.log.Warn("rate limit check failed", "name", "observed-prefix", "err", err)
		return true
	}
	return ok
}

// Counted returns a handler for a route that another package serves on the API's listeners: its
// requests count as those of the API (Rates.RequestsPerPrefix, HeldPerPrefix), and one past the
// share of its network gets 429.
func (s *Service) Counted(next http.Handler) http.Handler {
	return s.bounded(s.networks.begin, next)
}

// CountedProbe is Counted for the resources of a probe module, which count apart
// (Rates.ProbeRequestsPerPrefix).
func (s *Service) CountedProbe(next http.Handler) http.Handler {
	return s.bounded(s.networks.beginProbe, next)
}

func (s *Service) bounded(begin func(string) (*request, error), next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req, err := begin(clientPrefix(r))
		if err != nil {
			s.respondErr(w, r, err)
			return
		}
		defer req.end()
		next.ServeHTTP(w, r)
	})
}
