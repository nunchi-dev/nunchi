package ingest

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Regression tests for the rule that nothing in a sealed bundle adds evidence to its session. A
// bundle holder knows the public sid, every payloadId and every nonce the bundle names.

func (h *harness) connIDs(sid string) []string {
	h.t.Helper()
	conns, err := h.st.SessionConns(context.Background(), sid)
	if err != nil {
		h.t.Fatal(err)
	}
	ids := make([]string, len(conns))
	for i, c := range conns {
		ids[i] = c.ID
	}
	return ids
}

// serverRecord returns the raw of a server record in the session's sealed bundle, or nil when
// the bundle has none of that signal.
func (h *harness) serverRecord(sid, id string) map[string]any {
	h.t.Helper()
	f, ok := fileEntry(h.manifest(sid), "network/signals.jsonl")
	if !ok {
		return nil
	}
	data, err := h.st.Blobs().Get(context.Background(), f.SHA256)
	if err != nil {
		h.t.Fatal(err)
	}
	for _, line := range bytes.Split(bytes.TrimSpace(data), []byte{10}) {
		var rec struct {
			ID  string         `json:"id"`
			Raw map[string]any `json:"raw"`
		}
		if err := json.Unmarshal(line, &rec); err != nil {
			h.t.Fatalf("network/signals.jsonl line %s: %v", line, err)
		}
		if rec.ID == id {
			return rec.Raw
		}
	}
	return nil
}

// bundleText returns every file of the session's sealed bundle, concatenated.
func (h *harness) bundleText(sid string) string {
	h.t.Helper()
	var all bytes.Buffer
	for _, f := range h.manifest(sid).Files {
		data, err := h.st.Blobs().Get(context.Background(), f.SHA256)
		if err != nil {
			h.t.Fatal(err)
		}
		all.Write(data)
	}
	return all.String()
}

func TestBundleHolderAddsNoEvidence(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	victim := h.openConn(0x0a0a)
	sess := h.session()
	pcm := bytes.Repeat([]byte{0, 0, 0x80, 0x3f}, 64)
	declared := store.Digest(pcm)
	ref := []map[string]any{{"ref": declared, "mediaType": "application/vnd.nunchi.pcm-f32le", "sha256": declared, "bytes": len(pcm), "encoding": "upload"}}
	if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: ref}), nil); status != http.StatusOK {
		t.Fatalf("payload = %d %s", status, raw)
	}
	m := h.manifest(sess.SID)
	before := h.connIDs(sess.SID)

	attacker := h.openConn(0x5a5a) // another client, without the cookie
	h.now = h.now.Add(time.Minute)

	// 1. Resending the stored payload with a made-up nonce is a duplicate and changes nothing.
	forged := payload(m.SessionID, "n_made_up_by_the_holder", payloadOpts{payloadID: m.Segments[0].PayloadID})
	if status, resp, raw := h.collect(forged, nil); status != http.StatusOK || resp.Status != "duplicate" || resp.Nonce != "" {
		t.Errorf("forged duplicate = %d %s", status, raw)
	}
	// 2. The consumed nonce cannot ask for a plan.
	if r := h.do(http.MethodPost, "/plan", planRequest(t, sess.SID, sess.Nonce, "", exampleEnv), nil); r.status != http.StatusConflict {
		t.Errorf("plan with the consumed nonce = %d %s", r.status, r.body)
	}
	// 3. It cannot upload a blob its payload did not declare...
	junk := []byte("bytes the bundle never named")
	nonceProof := map[string]string{"Nunchi-Sid": sess.SID, "Nunchi-Nonce": sess.Nonce}
	if r := h.do(http.MethodPut, "/blobs/"+store.Digest(junk), junk, nonceProof); r.status != http.StatusForbidden {
		t.Errorf("upload of an undeclared blob = %d %s", r.status, r.body)
	}
	// ...and delivering the declared one binds nothing.
	if r := h.do(http.MethodPut, "/blobs/"+declared, pcm, nonceProof); r.status != http.StatusCreated {
		t.Errorf("upload of the declared blob = %d %s", r.status, r.body)
	}
	// 4. A probe cannot record under it.
	obs := store.Observation{Kind: store.ObservationDNS, Signal: "net.dns.resolver", Data: json.RawMessage(`{"resolver":"203.0.113.66"}`)}
	if err := h.st.ObserveNonce(ctx, sess.Nonce, obs); !errors.Is(err, store.ErrNonceClosed) {
		t.Errorf("probe observation under the consumed nonce: %v", err)
	}

	if after := h.connIDs(sess.SID); !slices.Equal(after, before) || slices.Contains(after, attacker) {
		t.Errorf("connections %v, want %v", after, before)
	}
	// The victim's next request reseals: the attacker's connection is not in it.
	h.connID = victim
	if r := h.do(http.MethodPost, "/session", nil, h.cookie(sess.SID)); r.status != http.StatusOK {
		t.Fatalf("resume = %d %s", r.status, r.body)
	}
	text := h.bundleText(sess.SID)
	if strings.Contains(text, attacker) || strings.Contains(text, "203.0.113.66") {
		t.Errorf("the bundle holds the bundle holder's evidence")
	}
	if !strings.Contains(text, string(pcm)) {
		t.Errorf("the declared blob is missing from the bundle")
	}
}

// A page whose probes fired but whose payload has not arrived keeps its nonce out of the bundle
// that another page's payload seals, so the nonce cannot be read from it and claimed.
func TestOpenNonceStaysOutOfBundles(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	h.openConn(0x0a0a)
	page1 := h.session()
	page2, err := h.st.IssueNonce(ctx, page1.SID)
	if err != nil {
		t.Fatal(err)
	}
	obs := store.Observation{Kind: store.ObservationDNS, Signal: "net.dns.resolver", Data: json.RawMessage(`{"resolver":"192.0.2.53"}`)}
	for _, n := range []string{page1.Nonce, page2} {
		if err := h.st.ObserveNonce(ctx, n, obs); err != nil {
			t.Fatal(err)
		}
	}
	if status, _, raw := h.collect(payload(page1.SID, page1.Nonce, payloadOpts{payloadID: uuid(1)}), nil); status != http.StatusOK {
		t.Fatalf("payload = %d %s", status, raw)
	}
	text := h.bundleText(page1.SID)
	if !strings.Contains(text, page1.Nonce) {
		t.Errorf("the consumed nonce's observation is missing")
	}
	if strings.Contains(text, page2) {
		t.Fatalf("the bundle names a nonce that can still claim a payload")
	}
	// Once page 2's payload uses it, its observation joins the bundle.
	if status, _, raw := h.collect(payload(page1.SID, page2, payloadOpts{payloadID: uuid(2)}), nil); status != http.StatusOK {
		t.Fatalf("page 2 payload = %d %s", status, raw)
	}
	if !strings.Contains(h.bundleText(page1.SID), page2) {
		t.Errorf("page 2's observation is missing after its payload")
	}
}

// A request that finds the payload claimed but not stored is not told "duplicate": the first
// request may still fail, and the client would drop its copy.
func TestInFlightPayloadIsRetryable(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	if c, err := h.st.ClaimPayload(context.Background(), sess.SID, uuid(1), sess.Nonce, true); err != nil || c != store.Claimed {
		t.Fatalf("claim: %v %v", c, err)
	}
	h.svc.cfg.AllowedOrigins = []string{demoOrigin}
	r := h.do(http.MethodPost, "/collect", payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1)}), map[string]string{"Origin": demoOrigin})
	if exposed := r.header.Get("Access-Control-Expose-Headers"); exposed != "Retry-After" {
		t.Errorf("a page on another origin reads the headers %q of the answer", exposed)
	}
	if r.status != http.StatusServiceUnavailable || r.header.Get("Retry-After") == "" || !strings.Contains(string(r.body), "payload-in-flight") {
		t.Errorf("in-flight payload = %d %s (Retry-After %q)", r.status, r.body, r.header.Get("Retry-After"))
	}
	// The holder vanished; after the lease the retry stores the payload.
	h.now = h.now.Add(h.st.Options().ClaimLease + time.Second)
	if status, resp, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1)}), nil); status != http.StatusOK || resp.Status != "stored" {
		t.Errorf("retry after the lease = %d %s", status, raw)
	}
}

// A reseal never replaces a bundle with one that holds less evidence.
func TestResealNeverShrinks(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1)}), nil); status != http.StatusOK {
		t.Fatalf("payload = %d %s", status, raw)
	}
	prev, _, err := h.st.BundleOf(ctx, sess.SID)
	if err != nil {
		t.Fatal(err)
	}
	m := h.manifest(sess.SID)
	smaller := *m
	smaller.Segments = nil
	if err := h.svc.checkNoShrink(ctx, prev, &smaller); !errors.Is(err, store.ErrEvidenceMissing) {
		t.Errorf("a lost segment: %v", err)
	}
	smaller = *m
	smaller.Files = slices.DeleteFunc(slices.Clone(m.Files), func(f contract.FileEntry) bool { return f.Path == "network/syn.pcapng" })
	if err := h.svc.checkNoShrink(ctx, prev, &smaller); !errors.Is(err, store.ErrEvidenceMissing) {
		t.Errorf("a lost capture: %v", err)
	}
	if err := h.svc.checkNoShrink(ctx, prev, m); err != nil {
		t.Errorf("the same evidence: %v", err)
	}
}

// A replayed payload or blob comes from the replay harness's loopback connection, which is not the
// client's: it binds nothing, and replayed uploads skip the upload rate limit.
func TestReplayBindsNothing(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.ReplayMode = true; c.Rates.BlobPerSession = 1 })
	harness := h.openConn(0x0a0a)
	sid, nonce := "s_stored_session_02", "n_stored_nonce_0003"
	pcm := bytes.Repeat([]byte{0, 0, 0x80, 0x3f}, 64)
	digest := store.Digest(pcm)
	ref := []map[string]any{{"ref": digest, "mediaType": "application/vnd.nunchi.pcm-f32le", "sha256": digest, "bytes": len(pcm), "encoding": "upload"}}
	replayed := func(method, path string, body []byte, hdr map[string]string) reply {
		req := httptest.NewRequest(method, path, bytes.NewReader(body))
		req.RemoteAddr, req.Host = "127.0.0.1:40000", "127.0.0.1:18080"
		req.Header.Set(ReplayHeader, "1")
		req.Header.Set(ReceivedAtHeader, "2026-11-30T08:00:00.250Z")
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		req = req.WithContext(store.WithConnID(req.Context(), harness))
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		return reply{status: rec.Code, body: rec.Body.Bytes()}
	}
	if r := replayed(http.MethodPost, "/collect", payload(sid, nonce, payloadOpts{payloadID: uuid(9), blobs: ref}), nil); r.status != http.StatusOK {
		t.Fatalf("replayed payload = %d %s", r.status, r.body)
	}
	proof := map[string]string{"Nunchi-Sid": sid, "Nunchi-Nonce": nonce}
	for i := 0; i < 2; i++ { // beyond the per-session upload limit of 1
		if r := replayed(http.MethodPut, "/blobs/"+digest, pcm, proof); r.status != http.StatusCreated && r.status != http.StatusOK {
			t.Fatalf("replayed upload #%d = %d %s", i+1, r.status, r.body)
		}
	}
	if conns := h.connIDs(sid); len(conns) != 0 {
		t.Errorf("replay bound connections %v", conns)
	}
	off := newHarness(t, nil)
	req := httptest.NewRequest(http.MethodPut, "/blobs/"+digest, bytes.NewReader(pcm))
	req.RemoteAddr = "127.0.0.1:40000"
	req.Header.Set(ReplayHeader, "1")
	rec := httptest.NewRecorder()
	off.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Errorf("a replayed upload without replay mode = %d %s", rec.Code, rec.Body)
	}
}

// Payloads nest arrays and objects at most 56 levels deep (MaxPayloadDepth): one 57 levels deep
// is refused before anything is stored, and one exactly 56 levels deep is stored.
func TestPayloadNestingLimit(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	body := func(id, nonce string, depth int) []byte {
		// The payload object, signals and the record take three levels; raw nests the rest.
		deep := any("deepest")
		for range depth - 3 {
			deep = map[string]any{"v": deep}
		}
		var doc map[string]any
		if err := json.Unmarshal(payloadWith(sess.SID, nonce, id, []map[string]any{record("env.navigator", "x")}), &doc); err != nil {
			t.Fatal(err)
		}
		doc["signals"].([]any)[0].(map[string]any)["raw"] = deep
		data, _ := json.Marshal(doc)
		if err := canonjson.CheckDepth(data, depth); err != nil || canonjson.CheckDepth(data, depth-1) == nil {
			t.Fatalf("the body is not %d levels deep: %v", depth, err)
		}
		return data
	}
	if status, _, raw := h.collect(body(uuid(1), sess.Nonce, MaxPayloadDepth+1), nil); status != http.StatusBadRequest || !strings.Contains(string(raw), "nested deeper") {
		t.Errorf("a payload nested %d levels deep = %d %s", MaxPayloadDepth+1, status, raw)
	}
	if segs, _ := h.st.Segments(context.Background(), sess.SID); len(segs) != 0 {
		t.Errorf("the refused payload stored %d segments", len(segs))
	}
	if _, stored, raw := h.collect(body(uuid(2), sess.Nonce, MaxPayloadDepth), nil); stored.Status != "stored" {
		t.Fatalf("a payload nested %d levels deep = %s", MaxPayloadDepth, raw)
	}
	// Every file of the bundle stays within the bundle file limit.
	ctx := context.Background()
	for _, f := range h.manifest(sess.SID).Files {
		if f.MediaType != "application/json" && f.MediaType != "application/x-ndjson" {
			continue
		}
		data, err := h.st.Blobs().Get(ctx, f.SHA256)
		if err != nil {
			t.Fatal(err)
		}
		if err := canonjson.Check(data); err != nil {
			t.Errorf("%s: %v", f.Path, err)
		}
	}
}

// The byte limits count a body at the larger of its decompressed size and its canonical size: a
// payload that spells numbers as 1e20 counts the 21 digits each is stored with.
func TestPayloadLimitsCountTheCanonicalSize(t *testing.T) {
	numbers := make([]any, 400)
	for i := range numbers {
		numbers[i] = json.Number("1e20")
	}
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	var doc map[string]any
	if err := json.Unmarshal(payloadWith(sess.SID, sess.Nonce, uuid(1), []map[string]any{record("env.navigator", "x")}), &doc); err != nil {
		t.Fatal(err)
	}
	doc["signals"].([]any)[0].(map[string]any)["raw"] = map[string]any{"n": numbers}
	body, _ := json.Marshal(doc)
	var p contract.CollectPayload
	if err := json.Unmarshal(body, &p); err != nil {
		t.Fatal(err)
	}
	pp, err := h.svc.preparePayload(context.Background(), &p, body, h.now)
	if err != nil {
		t.Fatal(err)
	}
	canon, err := canonjson.Canonicalize(body)
	if err != nil {
		t.Fatal(err)
	}
	if pp.bodySize != int64(len(canon)) || pp.bodySize < int64(len(body))+400*16 {
		t.Fatalf("counted %d bytes; the body has %d, its canonical form %d", pp.bodySize, len(body), len(canon))
	}
	h.svc.cfg.Limits.MaxBody = int64(len(body)) + 100 // the decompressed body fits, its canonical form does not
	if status, _, raw := h.collect(body, nil); status != http.StatusRequestEntityTooLarge || !strings.Contains(string(raw), "too-large") {
		t.Errorf("a payload whose canonical form is over MaxBody = %d %s", status, raw)
	}
	h.svc.cfg.Limits.MaxBody = DefaultLimits().MaxBody
	if _, stored, raw := h.collect(body, nil); stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	segs, err := h.st.Segments(context.Background(), sess.SID)
	if err != nil || len(segs) != 1 || segs[0].Bytes != int64(len(canon)) {
		t.Errorf("the segment counts %+v, not the canonical size %d: %v", segs, len(canon), err)
	}

	// An inline blob counts with its data member, which the stored document leaves out.
	data := bytes.Repeat([]byte{7}, 300)
	digest := store.Digest(data)
	blob := map[string]any{"ref": digest, "mediaType": "application/octet-stream", "sha256": digest, "bytes": len(data), "encoding": "base64", "data": base64.StdEncoding.EncodeToString(data)}
	withBlob := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(3), signals: []string{"env.navigator"}, blobs: []map[string]any{blob}})
	if err := json.Unmarshal(withBlob, &p); err != nil {
		t.Fatal(err)
	}
	if pp, err = h.svc.preparePayload(context.Background(), &p, withBlob, h.now); err != nil {
		t.Fatal(err)
	}
	if canon, err = canonjson.Canonicalize(withBlob); err != nil {
		t.Fatal(err)
	}
	if pp.bodySize != max(int64(len(withBlob)), int64(len(canon))) {
		t.Errorf("a payload with an inline blob counts %d; body %d, canonical %d", pp.bodySize, len(withBlob), len(canon))
	}
}

// A replay server on loopback refuses a page that rebinds its own name to 127.0.0.1 (review
// finding server-ingest-api-6, replay part).
func TestReplayRefusesRebinding(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.ReplayMode = true })
	body := payload("s_stored_session_03", "n_stored_nonce_0004", payloadOpts{payloadID: uuid(11), signals: []string{"env.navigator"}})
	send := func(host, origin string) int {
		req := httptest.NewRequest(http.MethodPost, "/collect", bytes.NewReader(body))
		req.RemoteAddr, req.Host = "127.0.0.1:40000", host
		req.Header.Set(ReplayHeader, "1")
		req.Header.Set(ReceivedAtHeader, "2026-11-30T08:00:00.250Z")
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		return rec.Code
	}
	if code := send("rebind.attacker.example:18080", "http://rebind.attacker.example:18080"); code != http.StatusForbidden {
		t.Errorf("a rebound page = %d", code)
	}
	if code := send("127.0.0.1:18080", "https://attacker.example"); code != http.StatusForbidden {
		t.Errorf("a cross-origin page = %d", code)
	}
	if code := send("127.0.0.1:18080", ""); code != http.StatusOK {
		t.Errorf("the replay harness = %d", code)
	}
}
