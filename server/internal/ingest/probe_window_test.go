package ingest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Probe evidence does not wait for a payload that never comes: when the probe window of a page
// nonce ends, the server closes the nonce and seals its observations. A page whose payload was
// refused or blocked, or that runs no script, still leaves its DNS, STUN and CSS evidence in the
// bundle, well inside the visit's hour (review findings contracts-bundle-r2-1, contracts-api-r2-3).
func TestProbeEvidenceIsSealedWhenItsWindowEnds(t *testing.T) {
	h := visitorHarness(t)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	obs := store.Observation{Kind: store.ObservationDNS, Signal: "net.dns.resolver", Data: json.RawMessage(`{"resolver":"192.0.2.53"}`)}
	if err := h.st.ObserveNonce(ctx, sess.Nonce, obs); err != nil {
		t.Fatal(err)
	}
	sweep := func() int {
		t.Helper()
		n, err := h.svc.SweepReseals(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}

	// While the window runs, the nonce can still claim a payload: no bundle names it.
	h.now = h.now.Add(9 * time.Minute)
	sweep()
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(h.bundleText(sess.SID), sess.Nonce) || h.serverRecord(sess.SID, "net.dns.resolver") != nil {
		t.Fatal("the bundle holds the observations of a nonce that can still claim a payload")
	}

	// The window and its grace are over: the sweep closes the nonce and seals what it recorded.
	h.now = h.now.Add(3 * time.Minute)
	if n := sweep(); n != 1 {
		t.Fatalf("sessions resealed after the window = %d, want 1", n)
	}
	if rec := h.serverRecord(sess.SID, "net.dns.resolver"); rec == nil {
		t.Fatal("the abandoned page's DNS evidence is not in the bundle")
	}
	nonces, _ := h.serverRecord(sess.SID, "storage.session-correlation")["nonces"].([]any)
	if !slices.Contains(nonces, any(sess.Nonce)) {
		t.Errorf("session-correlation nonces = %v, want the closed nonce", nonces)
	}
	if _, ok := fileEntry(h.manifest(sess.SID), "network/dns.jsonl"); !ok {
		t.Error("network/dns.jsonl is missing")
	}
	if n := sweep(); n != 0 {
		t.Errorf("a second sweep resealed %d sessions", n)
	}

	// The nonce that the bundle now names adds nothing: no payload, no plan, no upload, no
	// observation.
	status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1)}), nil)
	if status != http.StatusForbidden || !strings.Contains(string(raw), "unknown-nonce") {
		t.Errorf("a payload with the closed nonce = %d %s", status, raw)
	}
	if r := h.do(http.MethodPost, "/plan", planRequest(t, sess.SID, sess.Nonce, "", exampleEnv), nil); r.status != http.StatusForbidden || !bytes.Contains(r.body, []byte("unknown-nonce")) {
		t.Errorf("a plan with the closed nonce = %d %s", r.status, r.body)
	}
	blob := []byte("late blob")
	if r := h.do(http.MethodPut, "/blobs/"+store.Digest(blob), blob, map[string]string{"Nunchi-Sid": sess.SID, "Nunchi-Nonce": sess.Nonce}); r.status != http.StatusForbidden {
		t.Errorf("an upload with the closed nonce = %d %s", r.status, r.body)
	}
	if err := h.st.ObserveNonce(ctx, sess.Nonce, obs); !errors.Is(err, store.ErrNonceClosed) {
		t.Errorf("an observation for the closed nonce = %v", err)
	}
	// The page goes on with a new nonce of the same session.
	next := h.sessionAfter(sess.SID, "")
	if next.SID != sess.SID {
		t.Fatalf("POST /session started %s, want the same session", next.SID)
	}
	if status, _, raw := h.collect(payload(sess.SID, next.Nonce, payloadOpts{payloadID: uuid(1)}), nil); status != http.StatusOK {
		t.Errorf("a payload with a new nonce = %d %s", status, raw)
	}
}

// A plan request names its nonce before any payload does: it finds a nonce whose window ended
// closed, exactly as the payload would, also when no sweep has run yet.
func TestPlanClosesANonceWhoseWindowEnded(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	idle := h.nonce(sess.SID) // a page that fires no probe keeps its nonce
	obs := store.Observation{Kind: store.ObservationSTUN, Signal: "media.ice", Data: json.RawMessage(`{"mapped":"192.0.2.10:40000"}`)}
	if err := h.st.ObserveNonce(ctx, sess.Nonce, obs); err != nil {
		t.Fatal(err)
	}
	h.now = h.now.Add(store.ProbeWindow + store.LateObservationGrace)
	if r := h.do(http.MethodPost, "/plan", planRequest(t, sess.SID, sess.Nonce, "", exampleEnv), nil); r.status != http.StatusForbidden || !bytes.Contains(r.body, []byte("unknown-nonce")) {
		t.Fatalf("a plan after the probed nonce's window = %d %s", r.status, r.body)
	}
	if st, _, _ := h.st.NonceState(ctx, sess.Nonce); !st.Closed {
		t.Errorf("the nonce is not closed: %+v", st)
	}
	if r := h.do(http.MethodPost, "/plan", planRequest(t, sess.SID, idle, "", exampleEnv), nil); r.status != http.StatusOK {
		t.Errorf("a plan with a nonce that took no observation = %d %s", r.status, r.body)
	}
}

// An observation that a probe received before the payload used the nonce, and that reaches the
// store just after, is evidence of the page: it is accepted and the sweep seals it (W4, review
// finding server-probes-r2-1).
func TestLateProbeObservationIsSealed(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	received := h.now.Add(time.Second)
	h.now = h.now.Add(2 * time.Second)
	if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1)}), nil); status != http.StatusOK {
		t.Fatalf("payload = %d %s", status, raw)
	}
	h.now = h.now.Add(3 * time.Second) // the probe's queue delivers after the payload
	late := store.Observation{Kind: store.ObservationSTUN, Signal: "media.ice", At: received, Data: json.RawMessage(`{"mapped":"192.0.2.10:40000"}`)}
	if err := h.st.ObserveNonce(ctx, sess.Nonce, late); err != nil {
		t.Fatalf("an observation received before the payload: %v", err)
	}
	after := late
	after.At = h.now // received after the payload: someone read the nonce from the bundle
	if err := h.st.ObserveNonce(ctx, sess.Nonce, after); !errors.Is(err, store.ErrNonceClosed) {
		t.Errorf("an observation received after the payload = %v", err)
	}
	if h.serverRecord(sess.SID, "media.ice") != nil {
		t.Fatal("the late observation was sealed without a reseal")
	}
	h.now = h.now.Add(2 * time.Minute)
	if n, err := h.svc.SweepReseals(ctx); err != nil || n != 1 {
		t.Fatalf("sweep = %d, %v", n, err)
	}
	list, _ := h.serverRecord(sess.SID, "media.ice")["observations"].([]any)
	if len(list) != 1 {
		t.Errorf("media.ice observations = %v, want the one received before the payload", list)
	}
}

// Nothing of an abandoned page outlives the visit's retention: observations that were never
// sealed go with the session.
func TestUnsealedProbeEvidenceGoesWithItsSession(t *testing.T) {
	h := visitorHarness(t)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	h.now = h.now.Add(55 * time.Minute) // a page opened shortly before the visit's hour ends
	page := h.sessionAfter(sess.SID, "")
	if page.SID != sess.SID {
		t.Fatalf("POST /session started %s, want the same session", page.SID)
	}
	obs := store.Observation{Kind: store.ObservationDNS, Signal: "net.dns.resolver", Data: json.RawMessage(`{"resolver":"192.0.2.53"}`)}
	if err := h.st.ObserveNonce(ctx, page.Nonce, obs); err != nil {
		t.Fatal(err)
	}
	h.now = h.now.Add(6 * time.Minute)
	if n, err := h.svc.SweepRetention(ctx); err != nil || n != 1 {
		t.Fatalf("retention sweep = %d, %v", n, err)
	}
	if list, err := h.st.SessionObservations(ctx, sess.SID); err != nil || len(list) != 0 {
		t.Errorf("observations after the deletion = %v, %v", list, err)
	}
	if _, known, _ := h.st.NonceState(ctx, page.Nonce); known {
		t.Error("the nonce outlived its session")
	}
	h.now = h.now.Add(10 * time.Minute)
	if _, err := h.svc.SweepReseals(ctx); err != nil { // the reseal filed for the nonce finds nothing
		t.Fatal(err)
	}
	if _, ok, _ := h.st.BundleOf(ctx, sess.SID); ok {
		t.Error("the reseal sweep brought a deleted session's bundle back")
	}
}

// A nonce that the server closed when its probe window ended still takes its one late payload
// from the session's cookie holder: the payload is stored and joins the observations sealed under
// the nonce. Without the cookie (anyone holding a bundle) the nonce adds nothing, and /plan stays
// closed (review findings contracts-api-r3-1, contracts-bundle-r3-2).
func TestWindowClosedNonceTakesItsPayloadFromTheCookieHolder(t *testing.T) {
	h := demoHarness(t)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	cookie := h.cookie(sess.SID)
	cookie["Origin"] = demoOrigin // the page's own (TestLatePayloadNeedsAnAllowedOrigin)
	obs := store.Observation{Kind: store.ObservationDNS, Signal: "net.dns.resolver", Data: json.RawMessage(`{"resolver":"192.0.2.53"}`)}
	if err := h.st.ObserveNonce(ctx, sess.Nonce, obs); err != nil {
		t.Fatal(err)
	}
	h.now = h.now.Add(12 * time.Minute)
	if n, err := h.svc.SweepReseals(ctx); err != nil || n != 1 {
		t.Fatalf("the sweep after the window = %d, %v", n, err)
	}
	if st, _, _ := h.st.NonceState(ctx, sess.Nonce); !st.Closed {
		t.Fatalf("the nonce was not closed: %+v", st)
	}
	body := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
	if status, _, raw := h.collect(body, nil); status != http.StatusForbidden || !strings.Contains(string(raw), "unknown-nonce") {
		t.Errorf("the late payload without the cookie = %d %s", status, raw)
	}
	if r := h.do(http.MethodPost, "/plan", planRequest(t, sess.SID, sess.Nonce, "", exampleEnv), cookie); r.status != http.StatusForbidden {
		t.Errorf("a plan with the closed nonce and the cookie = %d %s", r.status, r.body)
	}
	_, stored, raw := h.collect(body, cookie)
	if stored.Status != "stored" || stored.Nonce == "" {
		t.Fatalf("the late payload with the cookie = %s", raw)
	}
	m := h.manifest(sess.SID)
	if len(m.Segments) != 1 || h.serverRecord(sess.SID, "net.dns.resolver") == nil {
		t.Errorf("the bundle holds %d segments; the DNS record is there: %v", len(m.Segments), h.serverRecord(sess.SID, "net.dns.resolver") != nil)
	}
	nonces, _ := h.serverRecord(sess.SID, "storage.session-correlation")["nonces"].([]any)
	if !slices.Equal(nonces, []any{sess.Nonce}) {
		t.Errorf("session-correlation nonces = %v, want the one nonce", nonces)
	}
	// The nonce took its one payload: another is refused, and a resend is a duplicate that gives
	// the follow-up nonce only to the cookie holder.
	other := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(2), signals: []string{"env.navigator"}})
	if status, _, raw := h.collect(other, cookie); status != http.StatusConflict {
		t.Errorf("a second payload with the nonce = %d %s", status, raw)
	}
	if _, resent, raw := h.collect(body, nil); resent.Status != "duplicate" || resent.Nonce != "" {
		t.Errorf("a resend without the cookie = %s", raw)
	}
	if _, resent, raw := h.collect(body, cookie); resent.Status != "duplicate" || resent.Nonce != stored.Nonce {
		t.Errorf("a resend with the cookie = %s", raw)
	}
}
