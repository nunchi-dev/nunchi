package ingest

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"slices"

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
}

// handleCollect ingests one payload (docs/specs/collect-payload.md, dedup layers 3 and 4).
func (s *Service) handleCollect(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if !s.allow(ctx, "payload-prefix", clientPrefix(r), s.cfg.Rates.PayloadPerPrefix) {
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
	if err := s.v.Validate(SchemaCollectPayload, body); err != nil {
		s.respondErr(w, r, fail(http.StatusBadRequest, "invalid-payload", "%v", err))
		return
	}
	var p contract.CollectPayload
	if err := json.Unmarshal(body, &p); err != nil {
		s.respondErr(w, r, fail(http.StatusBadRequest, "invalid-payload", "%v", err))
		return
	}
	if !s.allow(ctx, "payload-session", p.SID, s.cfg.Rates.PayloadPerSession) {
		s.respondErr(w, r, fail(http.StatusTooManyRequests, "rate-limited", "more than %d payloads per minute for this session", s.cfg.Rates.PayloadPerSession))
		return
	}
	if !s.cfg.RequireIssuedNonce {
		if _, _, err := s.st.StartSession(ctx, p.SID); err != nil {
			s.respondErr(w, r, err)
			return
		}
	}
	claim, err := s.st.ClaimPayload(ctx, p.SID, p.PayloadID, p.Nonce, s.cfg.RequireIssuedNonce)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	switch claim {
	case store.Duplicate:
		s.bindConn(ctx, p.SID)
		writeJSON(w, http.StatusOK, CollectResponse{Status: "duplicate", PayloadID: p.PayloadID})
		return
	case store.NonceReused:
		s.respondErr(w, r, fail(http.StatusConflict, "nonce-reused", "the nonce was already used by another payload"))
		return
	case store.NonceUnknown:
		s.respondErr(w, r, fail(http.StatusForbidden, "unknown-nonce", "the nonce was not issued to this session; call POST /session"))
		return
	}
	seg, err := s.storePayload(ctx, &p, body)
	if err == nil {
		err = s.st.CommitSegment(ctx, p.SID, seg)
	}
	if err != nil {
		if rerr := s.st.ReleasePayload(ctx, p.SID, p.PayloadID); rerr != nil {
			s.log.Error("release payload claim", "sid", p.SID, "err", rerr)
		}
		s.respondErr(w, r, err)
		return
	}
	s.bindConn(ctx, p.SID)
	if err := s.updateBrowser(ctx, &p); err != nil {
		s.log.Warn("update browser state", "sid", p.SID, "err", err)
	}
	n, err := s.RebuildBundle(ctx, p.SID)
	if err != nil {
		s.log.Error("rebuild bundle", "sid", p.SID, "err", err) // the payload is stored; the next rebuild retries
	}
	writeJSON(w, http.StatusOK, CollectResponse{Status: "stored", PayloadID: p.PayloadID, Segment: n})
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

var errBadBlob = errors.New("inline blob does not match its declared digest or size")

// storePayload writes the payload's content to the blob store: the signal results as JSON lines
// with their original bytes (only insignificant whitespace removed), inline blobs decoded and
// verified, and the envelope without signals and without inline data.
func (s *Service) storePayload(ctx context.Context, p *contract.CollectPayload, body []byte) (store.Segment, error) {
	blobs := s.st.Blobs()
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil {
		return store.Segment{}, fail(http.StatusBadRequest, "invalid-payload", "%v", err)
	}
	var rawSignals []json.RawMessage
	if err := json.Unmarshal(fields["signals"], &rawSignals); err != nil {
		return store.Segment{}, fail(http.StatusBadRequest, "invalid-payload", "%v", err)
	}
	var lines bytes.Buffer
	for _, raw := range rawSignals {
		if err := json.Compact(&lines, raw); err != nil {
			return store.Segment{}, fail(http.StatusBadRequest, "invalid-payload", "%v", err)
		}
		lines.WriteByte('\n')
	}
	signalsDigest, err := blobs.Put(ctx, lines.Bytes())
	if err != nil {
		return store.Segment{}, err
	}

	seg := store.Segment{
		PayloadID: p.PayloadID, Mode: p.Mode, PlanID: p.PlanID, ReceivedAt: s.now(), Attempt: p.Attempt,
		Nonce: p.Nonce, Signals: signalsDigest, SignalCount: len(rawSignals), ConsentLevel: p.ConsentLevel,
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

	var rawBlobs []map[string]json.RawMessage
	if b, ok := fields["blobs"]; ok {
		if err := json.Unmarshal(b, &rawBlobs); err != nil {
			return store.Segment{}, fail(http.StatusBadRequest, "invalid-payload", "%v", err)
		}
	}
	for i, b := range p.Blobs {
		ref := store.BlobRef{Ref: b.Ref, SHA256: b.SHA256, MediaType: b.MediaType, Bytes: b.Bytes, Encoding: b.Encoding}
		if b.Encoding == "base64" {
			data, err := base64.StdEncoding.DecodeString(b.Data)
			if err != nil {
				data, err = base64.RawStdEncoding.DecodeString(b.Data)
			}
			if err != nil || int64(len(data)) != b.Bytes || store.Digest(data) != b.SHA256 {
				return store.Segment{}, fail(http.StatusBadRequest, "invalid-blob", "blob %q: %v", b.Ref, errBadBlob)
			}
			if _, err := blobs.Put(ctx, data); err != nil {
				return store.Segment{}, err
			}
		}
		seg.Blobs = append(seg.Blobs, ref)
		if i < len(rawBlobs) {
			delete(rawBlobs[i], "data")
		}
	}
	delete(fields, "signals")
	if rawBlobs != nil {
		encoded, err := marshalNoEscape(rawBlobs)
		if err != nil {
			return store.Segment{}, err
		}
		fields["blobs"] = encoded
	}
	envelope, err := marshalNoEscape(fields)
	if err != nil {
		return store.Segment{}, err
	}
	if seg.Envelope, err = blobs.Put(ctx, envelope); err != nil {
		return store.Segment{}, err
	}
	return seg, nil
}

// marshalNoEscape encodes v without HTML escaping, so raw values keep their characters.
func marshalNoEscape(v any) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(b.Bytes(), "\n"), nil
}

// skipReasonsFinal are skip reasons that hold until the environment changes, so the plan does not
// ask again for such signals.
var skipReasonsFinal = []string{"unsupported", "context", "secure-context", "cross-origin-isolation"}

// updateBrowser records which signals the browser delivered (dedup layer 1 state).
func (s *Service) updateBrowser(ctx context.Context, p *contract.CollectPayload) error {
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
	now := s.now()
	states := map[string]store.SignalState{}
	for _, sig := range p.Signals {
		outcome := "ok"
		if !sig.OK {
			outcome = "error"
		}
		states[sig.ID] = store.SignalState{CollectedAt: now, Version: sig.V, SID: p.SID, Outcome: outcome}
	}
	for _, sk := range p.Skipped {
		if slices.Contains(skipReasonsFinal, sk.Reason) {
			if _, done := states[sk.ID]; !done {
				states[sk.ID] = store.SignalState{CollectedAt: now, Version: s.registry[sk.ID].Version, SID: p.SID, Outcome: "skipped:" + sk.Reason}
			}
		}
	}
	consent := p.ConsentLevel
	if consent == "" {
		consent = defaultConsent
	}
	return s.st.UpdateBrowser(ctx, key, p.EnvDigest, consent, states)
}
