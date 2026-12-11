package ingest

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Outcomes of a signal in a session's collection state that leave the signal due.
const (
	outcomeError   = "error"
	outcomeTimeout = "timeout"
)

var tierRank = map[string]int{"T0": 0, "T1": 1, "T2": 2, "T3": 3, "T4": 4}

// defaultConsent applies when a request names no consent level: T0 and T1 (plan §11).
const defaultConsent = "T1"

// handlePlan answers POST /plan with a collection plan (dedup layer 1, docs/specs/dedup.md). Plans
// look at the request's session alone: each visit has a bundle of its own, so a new session
// collects everything, whatever the same browser delivered before, and lastPlanId links nothing.
func (s *Service) handlePlan(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	none := func() { writeJSON(w, http.StatusOK, s.newPlan("none", "rate-limited", []string{})) }
	// A network over its limits gets no plan, at once: a 429 would make its pages collect
	// everything, and the store is not asked, which would hold the request until it answers.
	counted, err := s.networks.begin(clientPrefix(r))
	if err != nil {
		none()
		return
	}
	defer counted.end()
	// Before anything of the request is read: reading it is what the limit is for.
	if !s.allow(ctx, "plan-prefix", clientPrefix(r), s.cfg.Rates.PlanPerPrefix) {
		none()
		return
	}
	req, err := s.readPlanRequest(r)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	if !s.allow(ctx, "plan-session", req.SID, s.cfg.Rates.PlanPerSession) {
		none()
		return
	}
	issued, err := s.checkNonce(r, req.SID, req.Nonce)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	state, known, err := s.st.Collected(ctx, req.SID)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	fullRun, err := s.needsFullRun(ctx, req.SID)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	plan := s.decide(req.EnvDigest, req.ConsentLevel, state, known && !fullRun, s.probing(issued))
	if err := s.addProbes(&plan, req.Nonce, issued, req.ConsentLevel, state); err != nil {
		s.respondErr(w, r, err)
		return
	}
	s.bindLive(ctx, req.SID)
	s.steer(ctx, req.SID)
	writeJSON(w, http.StatusOK, plan)
}

// readPlanRequest reads and checks the body of POST /plan.
func (s *Service) readPlanRequest(r *http.Request) (*contract.PlanRequest, error) {
	body, err := readBody(r, s.cfg.Limits.MaxPlanBody, s.cfg.Limits.MaxPlanBody)
	if err != nil {
		return nil, err
	}
	invalid := func(err error) error {
		return fail(http.StatusBadRequest, "invalid-plan-request", "%v", err)
	}
	if err := canonjson.Check(body); err != nil {
		return nil, fail(http.StatusBadRequest, "invalid-request", "the plan request is not I-JSON: %v", err)
	}
	value, err := decodeRounded(body)
	if err != nil {
		return nil, invalid(err)
	}
	doc, _ := value.(map[string]any)
	for name, most := range map[string]int{"languages": 32, "uaBrands": 16, "screen": 3} { // as checkLengths
		if n := len(list(sub(doc, "env"), name)); n > most {
			return nil, invalid(fmt.Errorf("env.%s has %d elements, more than %d", name, n, most))
		}
	}
	if err := s.v.ValidateValue(SchemaPlanRequest, value); err != nil {
		return nil, invalid(err)
	}
	var req contract.PlanRequest
	var raw struct {
		Env json.RawMessage `json:"env"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		return nil, invalid(err)
	}
	_ = json.Unmarshal(body, &raw)
	digest, err := EnvDigest(raw.Env)
	if err != nil || digest != req.EnvDigest {
		return nil, fail(http.StatusBadRequest, "env-digest-mismatch", "envDigest is %s, the canonical env hashes to %s", req.EnvDigest, digest)
	}
	return &req, nil
}

// needsFullRun reports whether the next run of a session's pages has to collect everything: the
// session has no full payload yet, so its bundle lacks a fingerprint (a heartbeat that another
// session had no room for may have come first), or it has no room itself, so that the run's
// payload goes to a new session.
//
// It reads no segment, and a session without the note, whose payload was just stored, gets a full
// plan as well.
func (s *Service) needsFullRun(ctx context.Context, sid string) (bool, error) {
	if over, err := s.visitOver(ctx, sid); err != nil || over {
		return over, err
	}
	notes, err := s.st.SessionNotes(ctx, sid)
	if err != nil || notes[noteFull] != "" || notes[noteRoomUsed] == "" {
		return err == nil, err
	}
	var room sessionRoom
	if err := json.Unmarshal([]byte(notes[noteRoomUsed]), &room); err != nil {
		return false, fmt.Errorf("ingest: the room of session %s: %w", sid, err)
	}
	return !room.Full || room.Payloads >= s.cfg.Limits.MaxSessionSegments || room.Bytes >= s.cfg.Limits.MaxSessionBytes, nil
}

// checkNonce requires an open nonce: issued to the session by POST /session, not yet used by a
// payload and not closed by the server. A consumed nonce, such as one read from a bundle, cannot
// bind a connection here. A nonce whose probe window ended with observations is closed, as a
// payload that named it would find it (store.SettleNonce): the plan would be of no use to it.
// Payloads are checked by ClaimPayload. It returns when the nonce was issued.
func (s *Service) checkNonce(r *http.Request, sid, nonce string) (issued time.Time, err error) {
	st, ok, err := s.st.SettleNonce(r.Context(), nonce)
	switch {
	case err != nil:
		return time.Time{}, err
	case !ok || (!st.Issued && st.UsedBy == ""):
		return time.Time{}, fail(http.StatusForbidden, "unknown-nonce", "the nonce was not issued by this server; call POST /session")
	case st.SID != sid:
		return time.Time{}, fail(http.StatusConflict, "nonce-reused", "the nonce belongs to another session")
	case st.Closed:
		return time.Time{}, fail(http.StatusForbidden, "unknown-nonce", "the nonce was closed when its probe window ended; it still takes its payload with the session's cookie")
	case !st.Open():
		return time.Time{}, fail(http.StatusConflict, "nonce-reused", "the nonce was already used by a payload; call POST /session")
	}
	return st.IssuedAt, nil
}

// eligibleAt lists the signals that a page collects at a consent level (empty: the default).
// probing says whether the page's nonce may still probe: media.ice is nothing to a page that gets
// no ICE servers.
func (s *Service) eligibleAt(consent string, probing bool) []contract.SignalMeta {
	if consent == "" {
		consent = defaultConsent
	}
	var out []contract.SignalMeta
	for _, m := range s.eligible {
		if tierRank[m.Tier] <= tierRank[consent] && (m.Status != "research" || consent == "T4") && (m.ID != signalICE || probing) {
			out = append(out, m)
		}
	}
	return out
}

// decide applies the refresh rules within a session: full for its first run or a changed
// environment, delta for the signals that are due, heartbeat when everything is fresh. A signal to
// be refreshed every session is fresh once its session collected it.
func (s *Service) decide(envDigest, consent string, state store.CollectionState, known, probing bool) contract.CollectionPlan {
	eligible := s.eligibleAt(consent, probing)
	ids := func(list []contract.SignalMeta) []string {
		out := make([]string, len(list))
		for i, m := range list {
			out[i] = m.ID
		}
		return out
	}
	if !known {
		return s.newPlan("full", "new-browser", ids(eligible))
	}
	if state.EnvDigest != envDigest {
		return s.newPlan("full", "env-changed", ids(eligible))
	}
	now := s.now()
	var due []contract.SignalMeta
	for _, m := range eligible {
		st, ok := state.Signals[m.ID]
		switch {
		case !ok, st.Version < m.Version, st.Outcome == outcomeError, st.Outcome == outcomeTimeout:
			due = append(due, m) // never collected, an older collector, or no value last time
		case m.RefreshTTLDays > 0 && !now.Before(st.CollectedAt.Add(time.Duration(m.RefreshTTLDays)*24*time.Hour)):
			due = append(due, m)
		}
	}
	if len(due) > 0 {
		return s.newPlan("delta", "stale", ids(due))
	}
	return s.newPlan("heartbeat", "fresh", []string{})
}

func (s *Service) newPlan(mode, reason string, collect []string) contract.CollectionPlan {
	now := s.now()
	if collect == nil {
		collect = []string{}
	}
	return contract.CollectionPlan{
		PlanVersion: 1, PlanID: store.NewID("p"), Mode: mode, Reason: reason, Collect: collect,
		IssuedAt: formatTime(now), ExpiresAt: formatTime(now.Add(s.cfg.PlanTTL)),
		LockTTLMs: int(s.cfg.LockTTL.Milliseconds()),
	}
}
