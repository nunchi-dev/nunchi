package ingest

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"sync"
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

// MaxPayloadDepth bounds the nesting of a payload's arrays and objects ("[]" is one level;
// docs/specs/collect-payload.md, "Limits"). Bundle files nest at most canonjson.MaxDepth levels:
// the 8 levels between the two are for the documents that embed a raw value, such as the derived
// files and the visitor report.
const MaxPayloadDepth = 56

// handleCollect ingests one payload (docs/specs/collect-payload.md, dedup layers 3 and 4).
func (s *Service) handleCollect(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	replay, err := s.replayRequest(r)
	receivedAt := s.now()
	if err == nil && replay {
		receivedAt, err = replayedReceivedAt(r)
	}
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	if !replay && !s.allow(ctx, "payload-prefix", clientPrefix(r), s.cfg.Rates.PayloadPerPrefix) {
		s.respondErr(w, r, fail(http.StatusTooManyRequests, "rate-limited", "too many payloads from this network"))
		return
	}
	body, err := readWire(r, s.cfg.Limits.MaxCompressedBody, s.cfg.Limits.MaxBody)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	peek, err := s.admitPayload(ctx, body, replay)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	// The stored form is computed before anything is written or claimed: its size is what the
	// session limits and the network's storage budget count.
	p, pp, err := s.parsePayload(ctx, body, peek, receivedAt)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	if p.Mode == "heartbeat" && len(p.Signals) > 0 { // it records a visit without signals
		s.respondErr(w, r, fail(http.StatusBadRequest, "invalid-payload", "a heartbeat carries no signals, and this one has %d", len(p.Signals)))
		return
	}
	if err := checkBlobRefs(p); err != nil { // before the claim: a refused payload keeps its nonce
		s.respondErr(w, r, err)
		return
	}
	switch {
	case pp.bodySize > s.cfg.Limits.MaxBody:
		s.respondErr(w, r, fail(http.StatusRequestEntityTooLarge, "too-large", "the payload counts %d bytes in canonical form, more than %d", pp.bodySize, s.cfg.Limits.MaxBody))
		return
	case pp.bodySize > s.cfg.Limits.MaxSessionBytes:
		s.respondErr(w, r, fail(http.StatusRequestEntityTooLarge, "too-large", "the payload counts %d bytes, more than a session holds (%d)", pp.bodySize, s.cfg.Limits.MaxSessionBytes))
		return
	}
	if !replay {
		if err := s.chargeStored(ctx, r, pp.size); err != nil {
			s.respondErr(w, r, err)
			return
		}
	}
	if replay {
		// A replayed session has no server-issued nonce; it starts at its first segment.
		if err := s.startReplayed(ctx, p.SID, receivedAt); err != nil {
			s.respondErr(w, r, err)
			return
		}
	}
	// The session's cookie holder may also send the late payload of a nonce that the server
	// closed when its probe window ended (store.ClaimPayloadFromHolder); no one else may. A
	// browser attaches the cookie to a request that any site makes, and the bundle names the
	// nonce, so the request must come from a page of an allowed origin as well.
	holder := false
	if !replay {
		owner, _, _ := s.sessionFromCookie(r)
		if holder, err = s.holds(ctx, owner, p.SID); err != nil {
			s.respondErr(w, r, err)
			return
		}
	}
	claimIt := func() (store.Claim, error) {
		if holder && s.originAllowed(r) {
			return s.st.ClaimPayloadFromHolder(ctx, p.SID, p.PayloadID, p.Nonce)
		}
		return s.st.ClaimPayload(ctx, p.SID, p.PayloadID, p.Nonce, !replay)
	}
	claim, err := claimIt()
	// fetch and sendBeacon often carry one payload at the same instant: give the first request a
	// moment to store it, so the second one is answered "duplicate" as dedup layer 3 says.
	for wait := 0; err == nil && claim == store.InFlight && wait < inFlightPolls; wait++ {
		select {
		case <-ctx.Done():
			err = ctx.Err()
		case <-time.After(inFlightPoll):
			claim, err = claimIt()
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
		if holder {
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
		s.respondErr(w, r, errUnknownNonce)
		return
	}
	// From the claim on, the client's disconnect must not cancel the store: a claim left pending
	// would hold the payload until its lease ends.
	n, next, err := s.acceptClaimed(context.WithoutCancel(ctx), p, pp, replay)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, CollectResponse{Status: "stored", PayloadID: p.PayloadID, Segment: n, Nonce: next})
}

// admitPayload decides from a payload's session id and nonce whether its body is parsed at all. It
// is not without a nonce that the server issued to that session, however little it took to send;
// ClaimPayload then decides whether the nonce takes the payload. The session's payload rate
// counts here, before the body costs anything.
func (s *Service) admitPayload(ctx context.Context, body *requestBody, replay bool) (payloadPeek, error) {
	r, err := body.open()
	if err != nil {
		return payloadPeek{}, body.problem(err)
	}
	peek, err := peekPayload(r)
	if err != nil {
		return payloadPeek{}, body.problem(err)
	}
	if replay {
		return peek, nil
	}
	if !idRE.MatchString(peek.sid) || !idRE.MatchString(peek.nonce) {
		return payloadPeek{}, fail(http.StatusBadRequest, "invalid-payload", "the body is not a JSON object with a sid and a nonce")
	}
	switch st, known, err := s.st.NonceState(ctx, peek.nonce); {
	case err != nil:
		return payloadPeek{}, err
	case !known:
		// A payload that is stored already is a duplicate whatever nonce it names.
		if c, stored, err := s.st.PayloadClaim(ctx, peek.sid, peek.payloadID); err != nil {
			return payloadPeek{}, err
		} else if !stored || c != store.Duplicate {
			return payloadPeek{}, errUnknownNonce
		}
	case st.SID != peek.sid:
		return payloadPeek{}, fail(http.StatusConflict, "nonce-reused", "the nonce belongs to another session")
	}
	if !s.allow(ctx, "payload-session", peek.sid, s.cfg.Rates.PayloadPerSession) {
		return payloadPeek{}, fail(http.StatusTooManyRequests, "rate-limited", "more than %d payloads per minute for this session", s.cfg.Rates.PayloadPerSession)
	}
	return peek, nil
}

var errUnknownNonce = fail(http.StatusForbidden, "unknown-nonce", "the nonce was not issued to this session or expired, or it was closed when its probe window ended and the request lacks the session's cookie or an allowed Origin")

// acceptClaimed stores a claimed payload and seals it into the session's bundle. From the claim on,
// ctx must not be cancelled by the client: a claim left pending would hold the payload until its
// lease ends. The commit, the reseal and the follow-up nonce happen under the session lock, after
// checking that the session still exists, so a DELETE or a retention sweep that ran meanwhile is
// never undone. On an error the claim is released.
//
// A payload that the session has no room for is answered 413 session-full before anything is
// written, and the session is marked full: the page's next POST /session starts a new one
// (enterSession).
func (s *Service) acceptClaimed(ctx context.Context, p *contract.CollectPayload, pp *preparedPayload, replay bool) (int, string, error) {
	release := func(err error) (int, string, error) {
		if rerr := s.st.ReleasePayload(ctx, p.SID, p.PayloadID); rerr != nil {
			s.log.Error("release payload claim", "sid", p.SID, "err", rerr)
		}
		return 0, "", err
	}
	held, err := s.checkUploadedSizes(ctx, p)
	if err != nil {
		return release(err)
	}
	// Uploads already stored become the payload's: touch them, so that a blob collection under
	// way keeps them. One that went meanwhile counts as not received.
	if missing, err := s.st.Blobs().Touch(ctx, held...); err != nil {
		return release(err)
	} else if len(missing) > 0 {
		held = slices.DeleteFunc(held, func(d string) bool { return slices.Contains(missing, d) })
	}
	unreserve, err := s.reserveRoom(ctx, p.SID, pp.bodySize)
	if err != nil {
		return release(err)
	}
	seg, err := s.storePrepared(ctx, pp) // blobs only: shared and collected if unused
	if err != nil {
		unreserve()
		return release(err)
	}
	unlock := s.lockSession(p.SID)
	defer unlock()
	err = s.commitReserved(ctx, p.SID, seg, unreserve)
	if err != nil {
		return release(err)
	}
	// Declared uploads that arrived ahead of the payload are received; the others may follow while
	// its UploadWindow runs. An upload stored after the lookup marks itself (receiveUpload), and
	// one the lookup missed by a moment is found by the seal (addClient).
	if err := s.st.MarkBlobsReceived(ctx, p.SID, held...); err != nil {
		s.log.Error("record the payload's received uploads", "sid", p.SID, "err", err)
	}
	if !replay { // the replay harness's connection is not the client's
		s.bindConn(ctx, p.SID)
	}
	if err := s.updateCollected(ctx, p, pp.seg.ReceivedAt); err != nil {
		s.log.Warn("update the collection state", "sid", p.SID, "err", err)
	}
	n, _, err := s.rebuild(ctx, p.SID)
	if err != nil {
		// The payload is stored and its session is live (blob collection keeps its inputs): the
		// reseal sweep tries the seal again.
		s.log.Error("rebuild bundle", "sid", p.SID, "err", err)
		if err := s.st.ScheduleReseal(ctx, p.SID, s.now()); err != nil {
			s.log.Error("schedule a reseal", "sid", p.SID, "err", err)
		}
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

// roomUse is the room that payloads on their way take in a session.
type roomUse struct {
	segments int
	bytes    int64
}

// reserveRoom takes room in a session for a payload that counts size bytes, or refuses it with
// 413 session-full and marks the session full. A session whose visit is over or that another one
// replaced has no room at all (sessionOver). It checks under the session lock and counts the
// room that payloads on their way already reserved, so payloads that arrive together cannot pass
// the limits together, and a refused payload writes nothing. The returned function gives the room
// back; commitReserved calls it once the segment is committed and counted.
func (s *Service) reserveRoom(ctx context.Context, sid string, size int64) (func(), error) {
	unlock := s.lockSession(sid)
	defer unlock()
	if exists, err := s.sessionExists(ctx, sid); err != nil {
		return nil, err
	} else if !exists {
		return nil, errNoSession
	}
	over, err := s.sessionOver(ctx, sid)
	if err != nil {
		return nil, err
	}
	segs, err := s.st.Segments(ctx, sid)
	if err != nil {
		return nil, err
	}
	total := size
	for _, seg := range segs {
		total += seg.Bytes
	}
	s.roomMu.Lock()
	r := s.reserved[sid]
	full := over || len(segs)+r.segments >= s.cfg.Limits.MaxSessionSegments || total+r.bytes > s.cfg.Limits.MaxSessionBytes
	if !full {
		s.reserved[sid] = roomUse{segments: r.segments + 1, bytes: r.bytes + size}
	}
	s.roomMu.Unlock()
	if full {
		err := errSessionFull(s.cfg.Limits)
		s.markFullLocked(ctx, sid, err)
		return nil, err
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			s.roomMu.Lock()
			defer s.roomMu.Unlock()
			r := s.reserved[sid]
			r.segments, r.bytes = r.segments-1, r.bytes-size
			if r.segments <= 0 {
				delete(s.reserved, sid)
			} else {
				s.reserved[sid] = r
			}
		})
	}, nil
}

// commitReserved commits a segment whose room reserveRoom reserved and gives the reservation back:
// from then on the committed segment counts. The caller holds the session lock. A session deleted
// while the payload was on its way is not written to.
func (s *Service) commitReserved(ctx context.Context, sid string, seg store.Segment, unreserve func()) error {
	defer unreserve()
	if exists, err := s.sessionExists(ctx, sid); err != nil {
		return err
	} else if !exists {
		return errNoSession // deleted while the payload was on its way
	}
	return s.st.CommitSegment(ctx, sid, seg)
}

// sessionExists reports whether a session still has its record or its retention record: what a
// DELETE or a retention sweep removes.
func (s *Service) sessionExists(ctx context.Context, sid string) (bool, error) {
	if _, ok, err := s.st.Session(ctx, sid); err != nil || ok {
		return ok, err
	}
	_, ok, err := s.retainUntilOf(ctx, sid)
	return ok, err
}

// retainUntilOf returns when the data of a session ends; ok is false when none is kept. A session
// whose deletion has begun keeps none, though a step of it failed (store.Deleting).
func (s *Service) retainUntilOf(ctx context.Context, sid string) (until time.Time, ok bool, err error) {
	if begun, err := s.st.Deleting(ctx, sid); err != nil || begun {
		return time.Time{}, false, err
	}
	return s.st.RetainUntil(ctx, sid)
}

// checkPayloadLimits answers 413 for payloads over PAYLOAD_LIMITS before schema validation, which
// would answer 400.
func (s *Service) checkPayloadLimits(doc map[string]any) error {
	l := s.cfg.Limits
	tooLarge := func(what string, n, max int64) error {
		return fail(http.StatusRequestEntityTooLarge, "too-large", "%s: %d exceeds the limit of %d", what, n, max)
	}
	signals, _ := doc["signals"].([]any)
	skipped, _ := doc["skipped"].([]any)
	blobs, _ := doc["blobs"].([]any)
	switch {
	case len(signals) > l.MaxSignals:
		return tooLarge("signals", int64(len(signals)), int64(l.MaxSignals))
	case len(skipped) > l.MaxSkipped:
		return tooLarge("skipped", int64(len(skipped)), int64(l.MaxSkipped))
	case len(blobs) > l.MaxBlobs:
		return tooLarge("blobs", int64(len(blobs)), int64(l.MaxBlobs))
	}
	for _, v := range signals {
		sig, _ := v.(map[string]any)
		if runs, _ := sig["rawRuns"].([]any); len(runs) > l.MaxRawRuns {
			return tooLarge("rawRuns", int64(len(runs)), int64(l.MaxRawRuns))
		}
	}
	for _, v := range blobs {
		blob, _ := v.(map[string]any)
		number, _ := blob["bytes"].(json.Number)
		if n, err := number.Int64(); err == nil && n > l.MaxUploadBlob {
			return tooLarge("blob bytes", n, l.MaxUploadBlob)
		}
		data, _ := blob["data"].(string)
		if decoded := int64(base64.StdEncoding.DecodedLen(len(data))); decoded > l.MaxInlineBlob+2 {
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
// preparedPayload is a payload in the form it is stored: its client signal lines, its canonical
// document without inline blob data, and its decoded inline blobs. It is computed before anything
// is written, so its size can be checked first.
type preparedPayload struct {
	seg    store.Segment // without the Signals and Payload digests
	lines  []byte
	doc    []byte
	inline [][]byte
	// size is what the payload stores: doc, lines and inline blobs. The storage budget of the
	// sender's network counts it.
	size int64
	// bodySize is what the payload limits count (store.Segment.Bytes): the larger of the body's
	// decompressed size and the size of its canonical form, which is what ingest stores
	// (docs/specs/collect-payload.md, "Limits"). A number spelled 1e20 counts its 21 digits.
	bodySize int64
}

// preparePayload computes the stored form of a payload, which decodePayload decoded as p and doc
// from a text of size bytes. It writes nothing, and takes the data of the inline blobs out of doc.
func (s *Service) preparePayload(ctx context.Context, p *contract.CollectPayload, doc map[string]any, size int64, receivedAt time.Time) (*preparedPayload, error) {
	pp := &preparedPayload{}
	signals, _ := doc["signals"].([]any)
	var lines bytes.Buffer
	for _, sig := range signals {
		line, err := canonjson.Line(sig)
		if err != nil {
			return nil, fail(http.StatusBadRequest, "invalid-payload", "%v", err)
		}
		lines.Write(line)
	}
	pp.lines = lines.Bytes()

	seg := store.Segment{
		PayloadID: p.PayloadID, Mode: p.Mode, PlanID: p.PlanID, ReceivedAt: receivedAt, Attempt: p.Attempt,
		Nonce: p.Nonce, SignalCount: len(signals), ConsentLevel: p.ConsentLevel,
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
	var inlineData int64 // canonical size of the data members that the stored document leaves out
	for i, b := range p.Blobs {
		ref := store.BlobRef{Ref: b.Ref, SHA256: b.SHA256, MediaType: b.MediaType, Bytes: b.Bytes, Encoding: b.Encoding}
		if b.Encoding == "base64" {
			data, err := base64.StdEncoding.DecodeString(b.Data)
			if err != nil {
				data, err = base64.RawStdEncoding.DecodeString(b.Data)
			}
			if err != nil || int64(len(data)) != b.Bytes || store.Digest(data) != b.SHA256 {
				return nil, fail(http.StatusBadRequest, "invalid-blob", "blob %q does not match its declared digest or size", b.Ref)
			}
			pp.inline = append(pp.inline, data)
			pp.size += int64(len(data))
			if i < len(rawBlobs) {
				if obj, ok := rawBlobs[i].(map[string]any); ok {
					if text, ok := obj["data"].(string); ok {
						canon, err := canonjson.Marshal(text)
						if err != nil {
							return nil, fail(http.StatusBadRequest, "invalid-payload", "%v", err)
						}
						inlineData += int64(len(`,"data":`) + len(canon))
					}
					delete(obj, "data")
				}
			}
		}
		seg.Blobs = append(seg.Blobs, ref)
	}
	payloadDoc, err := canonjson.Line(doc)
	if err != nil {
		return nil, fail(http.StatusBadRequest, "invalid-payload", "%v", err)
	}
	pp.doc = payloadDoc
	pp.size += int64(len(pp.doc) + len(pp.lines))
	// The canonical form of the whole body is the stored document without its line feed, plus the
	// data members of its inline blobs: a blob object has other members, so each adds one comma.
	pp.bodySize = max(size, int64(len(pp.doc)-1)+inlineData)
	seg.Bytes = pp.bodySize
	pp.seg = seg
	return pp, nil
}

// storePrepared writes a prepared payload's blobs and returns its segment.
func (s *Service) storePrepared(ctx context.Context, pp *preparedPayload) (store.Segment, error) {
	blobs := s.st.Blobs()
	seg := pp.seg
	var err error
	if seg.Signals, err = blobs.Put(ctx, pp.lines); err != nil {
		return store.Segment{}, err
	}
	for _, data := range pp.inline {
		if _, err := blobs.Put(ctx, data); err != nil {
			return store.Segment{}, err
		}
	}
	if seg.Payload, err = blobs.Put(ctx, pp.doc); err != nil {
		return store.Segment{}, err
	}
	return seg, nil
}

// skipReasonsFinal are skip reasons that hold until the environment changes, so the plan does not
// ask again for such signals.
var skipReasonsFinal = []string{"unsupported", "context", "secure-context", "cross-origin-isolation"}

// inWindow reports whether the page itself skipped a collector. A skip in another context, such as
// a worker, says nothing about the window's result for the same signal.
func inWindow(sk contract.Skipped) bool { return sk.Ctx == "" || sk.Ctx == "window" }

// updateCollected records which signals a session has collected (dedup layer 1 state).
func (s *Service) updateCollected(ctx context.Context, p *contract.CollectPayload, at time.Time) error {
	states := map[string]store.SignalState{}
	window := map[string]bool{} // signals that the page itself delivered: its outcome decides
	for _, sig := range p.Signals {
		if sig.Ctx == "window" {
			window[sig.ID] = true
		} else if window[sig.ID] {
			continue
		}
		// A failed or timed-out result is recorded, but it does not make the signal fresh: decide
		// asks for it again on the next plan.
		outcome := "ok"
		switch {
		case sig.TimedOut:
			outcome = outcomeTimeout
		case !sig.OK:
			outcome = outcomeError
		}
		states[sig.ID] = store.SignalState{CollectedAt: at, Version: sig.V, Outcome: outcome}
	}
	for _, sk := range p.Skipped {
		if inWindow(sk) && slices.Contains(skipReasonsFinal, sk.Reason) {
			// The page's own outcome decides here too, over that of a worker that failed.
			if !window[sk.ID] {
				states[sk.ID] = store.SignalState{CollectedAt: at, Version: s.registry[sk.ID].Version, Outcome: "skipped:" + sk.Reason}
			}
		}
	}
	// A payload holds a result or a skip for everything that its plan asked for and its SDK
	// collects. A signal it does not mention is one its SDK has no collector for, such as one the
	// registry only plans: asking for it again would turn every later page of the visit into a
	// delta that delivers nothing.
	asked, err := s.askedFor(ctx, p)
	if err != nil {
		return err
	}
	mentioned := map[string]bool{}
	for _, sk := range p.Skipped {
		mentioned[sk.ID] = true
	}
	for _, id := range asked {
		if _, done := states[id]; !done && !mentioned[id] {
			states[id] = store.SignalState{CollectedAt: at, Version: s.registry[id].Version, Outcome: outcomeAbsent}
		}
	}
	return s.st.UpdateCollected(ctx, p.SID, p.EnvDigest, states)
}

// askedFor lists the signals that the run of a payload was to collect: those of the plan that was
// asked for with the payload's nonce, or, for a full run that got no plan, all. It is empty for a
// payload that follows another one of its page, such as an interaction's: the plan it names was
// asked for with that one's nonce.
func (s *Service) askedFor(ctx context.Context, p *contract.CollectPayload) ([]string, error) {
	plan, ok, err := s.st.NoncePlan(ctx, p.Nonce)
	if err != nil {
		return nil, err
	}
	if ok && plan.ID == p.PlanID {
		return plan.Collect, nil
	}
	if p.Mode != "full" {
		return nil, nil
	}
	var all []string
	for _, m := range s.eligibleAt(p.ConsentLevel) {
		all = append(all, m.ID)
	}
	return all, nil
}

// checkBlobRefs checks what a payload says about its blobs, without any I/O: each ref is its
// digest, one digest is never declared with two sizes, and every blob that a record refers to is
// one that the payload declares. A bundle then holds each of them or lists it in missingBlobs.
func checkBlobRefs(p *contract.CollectPayload) error {
	sizes := map[string]int64{}
	for _, b := range p.Blobs {
		if b.Ref != b.SHA256 {
			return fail(http.StatusBadRequest, "invalid-blob", "blob ref %q must equal its sha256 %q", b.Ref, b.SHA256)
		}
		if size, seen := sizes[b.SHA256]; seen && size != b.Bytes {
			return fail(http.StatusBadRequest, "invalid-blob", "blob %q is listed with two sizes, %d and %d", b.SHA256, size, b.Bytes)
		}
		sizes[b.SHA256] = b.Bytes
	}
	for _, sig := range p.Signals {
		for _, ref := range sig.BlobRefs {
			if _, declared := sizes[ref]; !declared {
				return fail(http.StatusBadRequest, "invalid-blob", "the %s record refers to blob %q, which the payload does not declare", sig.ID, ref)
			}
		}
	}
	return nil
}

// checkUploadedSizes compares the declared size of each upload that is already stored with the
// stored blob's size, and returns the uploads that are stored; inline blobs were checked against
// their data. A manifest entry that disagreed with its file would make the bundle unexportable.
// It runs after the claim, so a payload with an invented session or nonce costs no store lookup,
// and it looks each digest up once however often the payload lists it. Size is a metadata
// lookup: it never reads the blob.
func (s *Service) checkUploadedSizes(ctx context.Context, p *contract.CollectPayload) ([]string, error) {
	seen := map[string]bool{}
	var held []string
	for _, b := range p.Blobs {
		if b.Encoding != "upload" || seen[b.SHA256] {
			continue
		}
		seen[b.SHA256] = true
		size, ok, err := s.st.Blobs().Size(ctx, b.SHA256)
		switch {
		case err != nil:
			return nil, err
		case ok && size != b.Bytes:
			return nil, fail(http.StatusBadRequest, "invalid-blob", "blob %q has %d bytes, not the declared %d", b.SHA256, size, b.Bytes)
		case ok:
			held = append(held, b.SHA256)
		}
	}
	return held, nil
}

// errSessionFull is the answer to a payload that its session has no room for.
func errSessionFull(l Limits) error {
	return fail(http.StatusRequestEntityTooLarge, "session-full", "the session holds its maximum of %d payloads or %d bytes, or its visit is over; call POST /session to go on in a new session", l.MaxSessionSegments, l.MaxSessionBytes)
}

func isSessionFull(err error) bool {
	var he *httpError
	return errors.As(err, &he) && he.code == "session-full"
}

// markFullLocked notes that a session refused a payload as session-full (cause): its next POST
// /session starts a new session. Any other cause changes nothing, and neither does a session that
// was deleted meanwhile. The caller holds the session lock.
func (s *Service) markFullLocked(ctx context.Context, sid string, cause error) {
	if !isSessionFull(cause) {
		return
	}
	exists, err := s.sessionExists(ctx, sid)
	if err == nil && exists {
		var notes map[string]string
		if notes, err = s.st.SessionNotes(ctx, sid); err == nil && notes[noteFull] == "" {
			err = s.st.SetSessionNotes(ctx, sid, map[string]string{noteFull: fullRefused})
		}
	}
	if err != nil {
		s.log.Warn("mark the session full", "sid", sid, "err", err)
	}
}
