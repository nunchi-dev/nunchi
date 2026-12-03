package ingest

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// CollectResponse is the body of a 200 answer to POST /collect.
type CollectResponse struct {
	// Status is "stored" for a new payload and "duplicate" for a repeated (sid, payloadId).
	Status    string `json:"status"`
	PayloadID string `json:"payloadId"`
	// Segment is the 1-based position of the payload in the session's bundle (stored only).
	Segment int `json:"segment,omitempty"`
	// Nonce is a fresh nonce for the page's next payload (W1, contract PR #44). Every answer for
	// one payloadId carries the same value. Replay mode issues none.
	Nonce string `json:"nonce,omitempty"`
}

// inFlightPolls and inFlightPoll bound how long a request waits for another request that holds
// the claim on the same payload (fetch and sendBeacon racing) before answering 503.
const (
	inFlightPolls = 20
	inFlightPoll  = 100 * time.Millisecond
)

// handleCollect ingests one payload (docs/specs/collect-payload.md, dedup layers 3 and 4).
func (s *Service) handleCollect(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	replay, receivedAt, err := s.replayRequest(r)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	if !replay && !s.allow(ctx, "payload-prefix", clientPrefix(r), s.cfg.Rates.PayloadPerPrefix) {
		s.respondErr(w, r, fail(http.StatusTooManyRequests, "rate-limited", "too many payloads from this network"))
		return
	}
	body, err := readBody(r, s.cfg.Limits.MaxCompressedBody, s.cfg.Limits.MaxBody)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	if err := s.checkPayloadLimits(body); err != nil {
		s.respondErr(w, r, err)
		return
	}
	if err := canonjson.Check(body); err != nil {
		s.respondErr(w, r, fail(http.StatusBadRequest, "invalid-payload", "the payload is not I-JSON: %v", err))
		return
	}
	if err := s.v.Validate(SchemaCollectPayload, body); err != nil {
		s.respondErr(w, r, fail(http.StatusBadRequest, "invalid-payload", "%v", err))
		return
	}
	var p contract.CollectPayload
	if err := json.Unmarshal(body, &p); err != nil {
		s.respondErr(w, r, fail(http.StatusBadRequest, "invalid-payload", "%v", err))
		return
	}
	if err := s.checkBlobDeclarations(ctx, &p); err != nil { // before the claim: a refused payload keeps its nonce
		s.respondErr(w, r, err)
		return
	}
	if !replay && !s.allow(ctx, "payload-session", p.SID, s.cfg.Rates.PayloadPerSession) {
		s.respondErr(w, r, fail(http.StatusTooManyRequests, "rate-limited", "more than %d payloads per minute for this session", s.cfg.Rates.PayloadPerSession))
		return
	}
	if replay {
		// A replayed session has no server-issued nonce; it starts at its first segment.
		if _, _, err := s.st.StartSessionAt(ctx, p.SID, receivedAt); err != nil {
			s.respondErr(w, r, err)
			return
		}
	}
	claim, err := s.st.ClaimPayload(ctx, p.SID, p.PayloadID, p.Nonce, !replay)
	// fetch and sendBeacon often carry one payload at the same instant: give the first request a
	// moment to store it, so the second one is answered "duplicate" as dedup layer 3 says.
	for wait := 0; err == nil && claim == store.InFlight && wait < inFlightPolls; wait++ {
		select {
		case <-ctx.Done():
			err = ctx.Err()
		case <-time.After(inFlightPoll):
			claim, err = s.st.ClaimPayload(ctx, p.SID, p.PayloadID, p.Nonce, !replay)
		}
	}
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	switch claim {
	case store.InFlight:
		// Another request holds the claim and has not stored the payload yet. It may still fail,
		// so this is not a duplicate: the client retries, and then gets "duplicate" or stores it.
		w.Header().Set("Retry-After", "2")
		s.respondErr(w, r, fail(http.StatusServiceUnavailable, "payload-in-flight", "another request is storing this payload; retry"))
		return
	case store.Duplicate:
		// A duplicate changes nothing: its sender's connection is not bound, so (sid, payloadId)
		// taken from a bundle adds no evidence. A repeated send gets the follow-up nonce only from
		// the cookie holder: anyone holding a copy of the bundle could otherwise resend a stored
		// payload and use the nonce to add evidence.
		var next string
		if owner, _, _ := s.sessionFromCookie(r); owner == p.SID {
			if next, _, err = s.st.FollowUpNonce(ctx, p.SID, p.PayloadID); err != nil {
				s.log.Warn("read the follow-up nonce", "sid", p.SID, "err", err)
			}
		}
		writeJSON(w, http.StatusOK, CollectResponse{Status: "duplicate", PayloadID: p.PayloadID, Nonce: next})
		return
	case store.NonceReused:
		s.respondErr(w, r, fail(http.StatusConflict, "nonce-reused", "the nonce was already used by another payload"))
		return
	case store.NonceUnknown:
		s.respondErr(w, r, fail(http.StatusForbidden, "unknown-nonce", "the nonce was not issued to this session, expired, or was closed when its probe window ended; call POST /session"))
		return
	}
	// From the claim on, the client's disconnect must not cancel the store: a claim left pending
	// would hold the payload until its lease ends.
	n, next, err := s.acceptClaimed(context.WithoutCancel(ctx), &p, body, receivedAt, replay)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, CollectResponse{Status: "stored", PayloadID: p.PayloadID, Segment: n, Nonce: next})
}

// acceptClaimed stores a claimed payload and seals it into the session's bundle. From the claim on,
// ctx must not be cancelled by the client: a claim left pending would hold the payload until its
// lease ends. The commit, the reseal and the follow-up nonce happen under the session lock, after
// checking that the session still exists, so a DELETE or a retention sweep that ran meanwhile is
// never undone. On an error the claim is released.
//
// A payload that the session has no room for is answered 413 session-full, and the session is
// marked full: the page's next POST /session starts a new one (enterSession).
func (s *Service) acceptClaimed(ctx context.Context, p *contract.CollectPayload, body []byte, receivedAt time.Time, replay bool) (int, string, error) {
	release := func(err error) (int, string, error) {
		if rerr := s.st.ReleasePayload(ctx, p.SID, p.PayloadID); rerr != nil {
			s.log.Error("release payload claim", "sid", p.SID, "err", rerr)
		}
		return 0, "", err
	}
	// Checked here, before the payload's blobs are written, and again under the lock, where two
	// payloads that arrive together cannot both take the last place.
	if err := s.checkSessionRoom(ctx, p.SID, int64(len(body))); err != nil {
		s.markFull(ctx, p.SID, err)
		return release(err)
	}
	seg, err := s.storePayload(ctx, p, body, receivedAt) // blobs only: shared and collected if unused
	if err != nil {
		return release(err)
	}
	unlock := s.lockSession(p.SID)
	defer unlock()
	if exists, err := s.sessionExists(ctx, p.SID); err != nil {
		return release(err)
	} else if !exists {
		return release(errNoSession) // deleted while the payload was on its way
	}
	if err := s.checkSessionRoom(ctx, p.SID, int64(len(body))); err != nil {
		s.markFullLocked(ctx, p.SID, err)
		return release(err)
	}
	if err := s.st.CommitSegment(ctx, p.SID, seg); err != nil {
		return release(err)
	}
	if !replay { // the replay harness's connection is not the client's
		s.bindConn(ctx, p.SID)
	}
	if err := s.updateBrowser(ctx, p, receivedAt); err != nil {
		s.log.Warn("update browser state", "sid", p.SID, "err", err)
	}
	n, _, err := s.rebuild(ctx, p.SID)
	if err != nil {
		s.log.Error("rebuild bundle", "sid", p.SID, "err", err) // the payload is stored; the next rebuild retries
	}
	var next string
	if !replay {
		if next, err = s.st.IssueNonce(ctx, p.SID); err == nil {
			err = s.st.SetFollowUpNonce(ctx, p.SID, p.PayloadID, next)
		}
		if err != nil {
			s.log.Error("issue the follow-up nonce", "sid", p.SID, "err", err)
			next = ""
		}
	}
	return n, next, nil
}

// sessionExists reports whether a session still has its record or its retention record: what a
// DELETE or a retention sweep removes.
func (s *Service) sessionExists(ctx context.Context, sid string) (bool, error) {
	if _, ok, err := s.st.Session(ctx, sid); err != nil || ok {
		return ok, err
	}
	_, ok, err := s.st.RetainUntil(ctx, sid)
	return ok, err
}

// checkPayloadLimits answers 413 for payloads over PAYLOAD_LIMITS before schema validation, which
// would answer 400.
func (s *Service) checkPayloadLimits(body []byte) error {
	var lim struct {
		Signals []struct {
			RawRuns []json.RawMessage `json:"rawRuns"`
		} `json:"signals"`
		Skipped []json.RawMessage `json:"skipped"`
		Blobs   []struct {
			Bytes int64  `json:"bytes"`
			Data  string `json:"data"`
		} `json:"blobs"`
	}
	if err := json.Unmarshal(body, &lim); err != nil {
		return nil // malformed: schema validation reports it
	}
	l := s.cfg.Limits
	tooLarge := func(what string, n, max int64) error {
		return fail(http.StatusRequestEntityTooLarge, "too-large", "%s: %d exceeds the limit of %d", what, n, max)
	}
	switch {
	case len(lim.Signals) > l.MaxSignals:
		return tooLarge("signals", int64(len(lim.Signals)), int64(l.MaxSignals))
	case len(lim.Skipped) > l.MaxSkipped:
		return tooLarge("skipped", int64(len(lim.Skipped)), int64(l.MaxSkipped))
	case len(lim.Blobs) > l.MaxBlobs:
		return tooLarge("blobs", int64(len(lim.Blobs)), int64(l.MaxBlobs))
	}
	for _, sig := range lim.Signals {
		if len(sig.RawRuns) > l.MaxRawRuns {
			return tooLarge("rawRuns", int64(len(sig.RawRuns)), int64(l.MaxRawRuns))
		}
	}
	for _, b := range lim.Blobs {
		if b.Bytes > l.MaxUploadBlob {
			return tooLarge("blob bytes", b.Bytes, l.MaxUploadBlob)
		}
		if decoded := int64(base64.StdEncoding.DecodedLen(len(b.Data))); decoded > l.MaxInlineBlob+2 {
			return tooLarge("inline blob bytes", decoded, l.MaxInlineBlob)
		}
	}
	return nil
}

// storePayload writes the payload's content to the blob store in canonical JSON
// (docs/specs/evidence-bundle.md): the signal results as client/signals.jsonl lines, the whole
// payload as client/payloads/<payloadId>.json with only the data of inline blobs removed, and the
// inline blobs themselves, decoded and verified. Values are kept exactly; whitespace, member order
// and escaping become canonical.
func (s *Service) storePayload(ctx context.Context, p *contract.CollectPayload, body []byte, receivedAt time.Time) (store.Segment, error) {
	blobs := s.st.Blobs()
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var doc map[string]any
	if err := dec.Decode(&doc); err != nil {
		return store.Segment{}, fail(http.StatusBadRequest, "invalid-payload", "%v", err)
	}
	signals, _ := doc["signals"].([]any)
	var lines bytes.Buffer
	for _, sig := range signals {
		line, err := canonjson.Line(sig)
		if err != nil {
			return store.Segment{}, fail(http.StatusBadRequest, "invalid-payload", "%v", err)
		}
		lines.Write(line)
	}
	signalsDigest, err := blobs.Put(ctx, lines.Bytes())
	if err != nil {
		return store.Segment{}, err
	}

	seg := store.Segment{
		Bytes:     int64(len(body)),
		PayloadID: p.PayloadID, Mode: p.Mode, PlanID: p.PlanID, ReceivedAt: receivedAt, Attempt: p.Attempt,
		Nonce: p.Nonce, Signals: signalsDigest, SignalCount: len(signals), ConsentLevel: p.ConsentLevel,
		SDK: p.SDK, RegistryVersion: p.RegistryVersion, GrantedPermissions: p.GrantedPermissions,
	}
	if id, ok := store.ConnIDFrom(ctx); ok {
		seg.ConnID = id
	}
	seen := map[contract.CollectorRef]bool{}
	for _, sig := range p.Signals {
		ref := contract.CollectorRef{ID: sig.ID, Version: sig.V}
		if !seen[ref] {
			seen[ref] = true
			seg.Collectors = append(seg.Collectors, ref)
		}
	}

	rawBlobs, _ := doc["blobs"].([]any)
	for i, b := range p.Blobs {
		ref := store.BlobRef{Ref: b.Ref, SHA256: b.SHA256, MediaType: b.MediaType, Bytes: b.Bytes, Encoding: b.Encoding}
		if b.Encoding == "base64" {
			data, err := base64.StdEncoding.DecodeString(b.Data)
			if err != nil {
				data, err = base64.RawStdEncoding.DecodeString(b.Data)
			}
			if err != nil || int64(len(data)) != b.Bytes || store.Digest(data) != b.SHA256 {
				return store.Segment{}, fail(http.StatusBadRequest, "invalid-blob", "blob %q does not match its declared digest or size", b.Ref)
			}
			if _, err := blobs.Put(ctx, data); err != nil {
				return store.Segment{}, err
			}
			if i < len(rawBlobs) {
				if obj, ok := rawBlobs[i].(map[string]any); ok {
					delete(obj, "data")
				}
			}
		}
		seg.Blobs = append(seg.Blobs, ref)
	}
	payloadDoc, err := canonjson.Line(doc)
	if err != nil {
		return store.Segment{}, fail(http.StatusBadRequest, "invalid-payload", "%v", err)
	}
	if seg.Payload, err = blobs.Put(ctx, payloadDoc); err != nil {
		return store.Segment{}, err
	}
	return seg, nil
}

// skipReasonsFinal are skip reasons that hold until the environment changes, so the plan does not
// ask again for such signals.
var skipReasonsFinal = []string{"unsupported", "context", "secure-context", "cross-origin-isolation"}

// updateBrowser records which signals the browser delivered (dedup layer 1 state).
func (s *Service) updateBrowser(ctx context.Context, p *contract.CollectPayload, at time.Time) error {
	key, ok, err := s.st.SessionBrowser(ctx, p.SID)
	if err != nil {
		return err
	}
	if !ok {
		key = store.NewID("b")
		if err := s.st.BindBrowser(ctx, p.SID, key); err != nil {
			return err
		}
	}
	states := map[string]store.SignalState{}
	for _, sig := range p.Signals {
		// A failed or timed-out result is recorded, but it does not make the signal fresh: decide
		// asks for it again on the next plan.
		outcome := "ok"
		switch {
		case sig.TimedOut:
			outcome = outcomeTimeout
		case !sig.OK:
			outcome = outcomeError
		}
		states[sig.ID] = store.SignalState{CollectedAt: at, Version: sig.V, SID: p.SID, Outcome: outcome}
	}
	for _, sk := range p.Skipped {
		if slices.Contains(skipReasonsFinal, sk.Reason) {
			if _, done := states[sk.ID]; !done {
				states[sk.ID] = store.SignalState{CollectedAt: at, Version: s.registry[sk.ID].Version, SID: p.SID, Outcome: "skipped:" + sk.Reason}
			}
		}
	}
	consent := p.ConsentLevel
	if consent == "" {
		consent = defaultConsent
	}
	return s.st.UpdateBrowser(ctx, key, p.EnvDigest, consent, states)
}

// checkBlobDeclarations checks what a payload says about its blobs before anything is claimed:
// each ref is its sha256, one digest has one size, and an upload that already arrived has the
// declared size. A manifest entry that disagreed with its file would make the bundle unexportable.
func (s *Service) checkBlobDeclarations(ctx context.Context, p *contract.CollectPayload) error {
	sizes := map[string]int64{}
	for _, b := range p.Blobs {
		if b.Ref != b.SHA256 {
			return fail(http.StatusBadRequest, "invalid-blob", "blob ref %q must equal its sha256 %q", b.Ref, b.SHA256)
		}
		if size, seen := sizes[b.SHA256]; seen && size != b.Bytes {
			return fail(http.StatusBadRequest, "invalid-blob", "blob %q is listed with two sizes, %d and %d", b.SHA256, size, b.Bytes)
		}
		sizes[b.SHA256] = b.Bytes
		if b.Encoding != "upload" {
			continue // inline blobs are checked against their data when stored
		}
		if size, ok, err := s.st.Blobs().Size(ctx, b.SHA256); err != nil {
			return err
		} else if ok && size != b.Bytes {
			return fail(http.StatusBadRequest, "invalid-blob", "blob %q has %d bytes, not the declared %d", b.SHA256, size, b.Bytes)
		}
	}
	return nil
}

// checkSessionRoom refuses a payload that would take the session past its limits
// (Limits.MaxSessionSegments, MaxSessionBytes): every rebuild re-reads all of a session's
// segments, so an unbounded session would let one client exhaust disk and memory.
func (s *Service) checkSessionRoom(ctx context.Context, sid string, size int64) error {
	segs, err := s.st.Segments(ctx, sid)
	if err != nil {
		return err
	}
	total := size
	for _, seg := range segs {
		total += seg.Bytes
	}
	if len(segs) >= s.cfg.Limits.MaxSessionSegments || total > s.cfg.Limits.MaxSessionBytes {
		return errSessionFull(s.cfg.Limits)
	}
	return nil
}

// errSessionFull is the answer to a payload that its session has no room for.
func errSessionFull(l Limits) error {
	return fail(http.StatusRequestEntityTooLarge, "session-full", "the session holds its maximum of %d payloads or %d bytes; call POST /session to go on in a new session", l.MaxSessionSegments, l.MaxSessionBytes)
}

func isSessionFull(err error) bool {
	var he *httpError
	return errors.As(err, &he) && he.code == "session-full"
}

// markFull notes that a session refused a payload as session-full (cause): its next POST /session
// starts a new session. Any other cause changes nothing, and neither does a session that was
// deleted meanwhile.
func (s *Service) markFull(ctx context.Context, sid string, cause error) {
	if !isSessionFull(cause) {
		return
	}
	unlock := s.lockSession(sid)
	defer unlock()
	s.markFullLocked(ctx, sid, cause)
}

// markFullLocked is markFull for a caller that holds the session lock.
func (s *Service) markFullLocked(ctx context.Context, sid string, cause error) {
	if !isSessionFull(cause) {
		return
	}
	exists, err := s.sessionExists(ctx, sid)
	if err == nil && exists {
		err = s.st.SetSessionNotes(ctx, sid, map[string]string{noteFull: "1"})
	}
	if err != nil {
		s.log.Warn("mark the session full", "sid", sid, "err", err)
	}
}
