package ingest

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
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

// outcomeAbsent is the outcome of a signal that a payload does not mention though its plan asked
// for it: its SDK has no collector for it, and the plans of the session do not ask again.
const outcomeAbsent = "absent"

var tierRank = map[string]int{"T0": 0, "T1": 1, "T2": 2, "T3": 3, "T4": 4}

// defaultConsent applies when a request names no consent level: T0 and T1 (plan §11).
const defaultConsent = "T1"

// handlePlan answers POST /plan with a collection plan (dedup layer 1, docs/specs/dedup.md). Plans
// look at the request's session alone: each visit has a bundle of its own, so a new session
// collects everything, whatever the same browser delivered before, and lastPlanId links nothing.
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
	plan := s.decide(req.EnvDigest, req.ConsentLevel, state, known && !fullRun)
	s.withLive(ctx, req.SID, func() {
		s.bindConn(ctx, req.SID)
		if err := s.st.SetNoncePlan(ctx, req.Nonce, store.NoncePlan{ID: plan.PlanID, Collect: plan.Collect}); err != nil {
			s.log.Warn("keep what a plan asked for", "sid", req.SID, "err", err)
		}
	})
	writeJSON(w, http.StatusOK, plan)
}

// needsFullRun reports whether the next run of a session's pages has to collect everything: the
// session has no full payload yet, so its bundle lacks a fingerprint (a heartbeat that another
// session had no room for may have come first), or it has no room itself, so that the run's
// payload goes to a new session.
func (s *Service) needsFullRun(ctx context.Context, sid string) (bool, error) {
	if out, err := s.outOfRoom(ctx, sid); err != nil || out {
		return out, err
	}
	segs, err := s.st.Segments(ctx, sid)
	return !slices.ContainsFunc(segs, func(seg store.Segment) bool { return seg.Mode == "full" }), err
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

// eligibleAt lists the signals that a page collects at a consent level (empty: the default).
func (s *Service) eligibleAt(consent string) []contract.SignalMeta {
	if consent == "" {
		consent = defaultConsent
	}
	var out []contract.SignalMeta
	for _, m := range s.eligible {
		if tierRank[m.Tier] <= tierRank[consent] {
			out = append(out, m)
		}
	}
	return out
}

// decide applies the refresh rules within a session: full for its first run or a changed
// environment, delta for the signals that are due, heartbeat when everything is fresh. A signal to
// be refreshed every session is fresh once its session collected it.
func (s *Service) decide(envDigest, consent string, state store.CollectionState, known bool) contract.CollectionPlan {
	eligible := s.eligibleAt(consent)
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
