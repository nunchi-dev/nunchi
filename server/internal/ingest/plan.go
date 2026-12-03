package ingest

import (
	"encoding/json"
	"net/http"
	"slices"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Outcomes of a signal in a browser's collection state that leave the signal due.
const (
	outcomeError   = "error"
	outcomeTimeout = "timeout"
)

var tierRank = map[string]int{"T0": 0, "T1": 1, "T2": 2, "T3": 3, "T4": 4}

// defaultConsent applies when a request names no consent level: T0 and T1 (plan §11).
const defaultConsent = "T1"

// handlePlan answers POST /plan with a collection plan (dedup layer 1, docs/specs/dedup.md).
func (s *Service) handlePlan(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	limited := !s.allow(ctx, "plan-prefix", clientPrefix(r), s.cfg.Rates.PlanPerPrefix)
	body, err := readBody(r, s.cfg.Limits.MaxPlanBody, s.cfg.Limits.MaxPlanBody)
	if err == nil {
		if cerr := canonjson.Check(body); cerr != nil {
			err = fail(http.StatusBadRequest, "invalid-request", "the plan request is not I-JSON: %v", cerr)
		}
	}
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	if err := s.v.Validate(SchemaPlanRequest, body); err != nil {
		s.respondErr(w, r, fail(http.StatusBadRequest, "invalid-plan-request", "%v", err))
		return
	}
	var req contract.PlanRequest
	var raw struct {
		Env json.RawMessage `json:"env"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		s.respondErr(w, r, fail(http.StatusBadRequest, "invalid-plan-request", "%v", err))
		return
	}
	_ = json.Unmarshal(body, &raw)
	digest, err := EnvDigest(raw.Env)
	if err != nil || digest != req.EnvDigest {
		s.respondErr(w, r, fail(http.StatusBadRequest, "env-digest-mismatch", "envDigest is %s, the canonical env hashes to %s", req.EnvDigest, digest))
		return
	}
	if limited || !s.allow(ctx, "plan-session", req.SID, s.cfg.Rates.PlanPerSession) {
		writeJSON(w, http.StatusOK, s.newPlan("none", "rate-limited", []string{}))
		return
	}
	if err := s.checkNonce(r, req.SID, req.Nonce); err != nil {
		s.respondErr(w, r, err)
		return
	}
	key, err := s.browserKey(r, req.SID, req.LastPlanID)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	state, known, err := s.st.Browser(ctx, key)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	consent := req.ConsentLevel
	if consent == "" {
		consent = defaultConsent
	}
	plan := s.decide(req.SID, req.EnvDigest, consent, state, known)
	rec := store.PlanRecord{
		PlanID: plan.PlanID, SID: req.SID, BrowserKey: key, Mode: plan.Mode, Reason: plan.Reason,
		Collect: plan.Collect, EnvDigest: req.EnvDigest, IssuedAt: s.now(),
	}
	if err := s.st.SavePlan(ctx, rec); err != nil {
		s.respondErr(w, r, err)
		return
	}
	s.bindConn(ctx, req.SID)
	writeJSON(w, http.StatusOK, plan)
}

// checkNonce requires an open nonce: issued to the session by POST /session, not yet used by a
// payload and not closed by the server. A consumed nonce, such as one read from a bundle, cannot
// bind a connection here. A nonce whose probe window ended with observations is closed, as a
// payload that named it would find it (store.SettleNonce): the plan would be of no use to it.
// Payloads are checked by ClaimPayload.
func (s *Service) checkNonce(r *http.Request, sid, nonce string) error {
	st, ok, err := s.st.SettleNonce(r.Context(), nonce)
	switch {
	case err != nil:
		return err
	case !ok || (!st.Issued && st.UsedBy == ""):
		return fail(http.StatusForbidden, "unknown-nonce", "the nonce was not issued by this server; call POST /session")
	case st.SID != sid:
		return fail(http.StatusConflict, "nonce-reused", "the nonce belongs to another session")
	case st.Closed:
		return fail(http.StatusForbidden, "unknown-nonce", "the nonce was closed when its probe window ended; it still takes its payload with the session's cookie")
	case !st.Open():
		return fail(http.StatusConflict, "nonce-reused", "the nonce was already used by a payload; call POST /session")
	}
	return nil
}

// browserKey finds the browser a plan request comes from: the session's browser, else the
// browser of the plan it followed last, else a new browser.
//
// A planId is public: every payload and manifest carries it. So the plan it names links this
// session to that plan's browser only when the plan's session was contributed under the request's
// visitor cookie. A planId read from a bundle links nothing, and a visitor's collection state is
// never shared with another session's payloads.
func (s *Service) browserKey(r *http.Request, sid, lastPlanID string) (string, error) {
	ctx := r.Context()
	if key, ok, err := s.st.SessionBrowser(ctx, sid); err != nil || ok {
		return key, err
	}
	key := ""
	if _, vid, hasVisitor := requestVisitor(r); lastPlanID != "" && hasVisitor {
		p, ok, err := s.st.Plan(ctx, lastPlanID)
		if err != nil {
			return "", err
		}
		if ok {
			sessions, err := s.st.VisitorSessions(ctx, vid)
			if err != nil {
				return "", err
			}
			if slices.Contains(sessions, p.SID) {
				key = p.BrowserKey
			}
		}
	}
	if key == "" {
		key = store.NewID("b")
	}
	return key, s.st.BindBrowser(ctx, sid, key)
}

// decide applies the refresh rules: full for a new browser or a changed environment, delta for
// the signals that are due, heartbeat when everything is fresh.
func (s *Service) decide(sid, envDigest, consent string, state store.BrowserState, known bool) contract.CollectionPlan {
	var eligible []contract.SignalMeta
	for _, m := range s.eligible {
		if tierRank[m.Tier] <= tierRank[consent] {
			eligible = append(eligible, m)
		}
	}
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
		case m.RefreshEverySession && st.SID != sid:
			due = append(due, m)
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
