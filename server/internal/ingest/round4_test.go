package ingest

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/h2cap/h2test"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

// Regression tests for the fourth review round: blob digests that no payload declares, visits
// and the sessions that replace them, evidence added by whoever holds a bundle, cookie-heavy
// requests, and replays.

// A record refers only to blobs that its own payload declares: a digest that is neither a file
// of the bundle nor in missingBlobs would leave readers with a gap nobody can explain
// (contracts-api-r4-1, contracts-bundle-r4-2). A refused payload keeps its nonce.
func TestUndeclaredBlobRefIsRefused(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	content := []byte("a canvas readback")
	digest := store.Digest(content)
	send := func(nonce string, n int, declares bool) (int, CollectResponse, []byte) {
		rec := record("env.navigator", "x")
		rec["blobRefs"] = []string{digest}
		var doc map[string]any
		if err := json.Unmarshal(payloadWith(sess.SID, nonce, uuid(n), []map[string]any{rec}), &doc); err != nil {
			t.Fatal(err)
		}
		if declares {
			doc["blobs"] = []any{uploadRef(content, "image/png")}
		}
		body, _ := json.Marshal(doc)
		return h.collect(body, nil)
	}
	if status, _, raw := send(sess.Nonce, 1, false); status != http.StatusBadRequest || !strings.Contains(string(raw), "invalid-blob") {
		t.Fatalf("a payload with an undeclared blob ref = %d %s", status, raw)
	}
	_, stored, raw := send(sess.Nonce, 1, true)
	if stored.Status != "stored" {
		t.Fatalf("the payload that declares it = %s", raw)
	}
	// What an earlier payload declared does not count: each payload stands on its own.
	if status, _, raw := send(stored.Nonce, 2, false); status != http.StatusBadRequest {
		t.Errorf("a ref declared by an earlier payload = %d %s", status, raw)
	}
}

// The pending list is read in pages after a cursor, so bundles that a worker cannot analyse,
// which stay on it, hide no newer one (contracts-api-r4-1).
func TestPendingListHasACursor(t *testing.T) {
	h := newHarness(t, nil)
	admin := h.svc.AdminHandler("", false)
	page := func(query string) (sids []string, next string) {
		t.Helper()
		rec := adminCall(t, admin, http.MethodGet, "/admin/v1/analysis/pending"+query, nil, "")
		var out struct {
			Items []pendingItem `json:"items"`
			Next  string        `json:"next"`
		}
		decodeBody(t, rec, &out)
		for _, it := range out.Items {
			sids = append(sids, it.SID)
		}
		return sids, out.Next
	}
	var want []string
	for n := range 3 {
		want = append(want, h.visit(n+1))
		h.now = h.now.Add(time.Second)
	}
	var got []string
	next := ""
	for range 3 {
		var sids []string
		sids, next = page("?limit=1&after=" + next)
		got = append(got, sids...)
	}
	if !slices.Equal(got, want) {
		t.Errorf("pages of one = %v, want %v", got, want)
	}
	if sids, again := page("?after=" + next); len(sids) != 0 || again != next {
		t.Errorf("past the end: %v, next %q; want nothing and the same cursor", sids, again)
	}
	// A bundle sealed again takes a new place, after the cursor.
	if status, _, raw := h.collect(payload(want[0], h.nonce(want[0]), payloadOpts{payloadID: uuid(9)}), nil); status != http.StatusOK {
		t.Fatalf("payload = %d %s", status, raw)
	}
	if sids, _ := page("?after=" + next); !slices.Equal(sids, want[:1]) {
		t.Errorf("after a reseal: %v, want %v", sids, want[:1])
	}
	if sids, _ := page(""); len(sids) != 3 {
		t.Errorf("without a cursor: %v", sids)
	}
	for _, bad := range []string{"x", "12", "x.s_1"} {
		if rec := adminCall(t, admin, http.MethodGet, "/admin/v1/analysis/pending?after="+bad, nil, ""); rec.Code != http.StatusBadRequest {
			t.Errorf("cursor %q = %d", bad, rec.Code)
		}
	}
}

// A visitor session is one visit. Once its hour is over, a contributed session stays as it is:
// it takes no payload, upload or connection, and the visitor's next page starts a new session,
// which is not contributed (contracts-api-r4-2).
func TestVisitorSessionIsOneVisit(t *testing.T) {
	ctx := context.Background()
	h := demoHarness(t)
	h.openConn(0x0a0a)
	first := h.session()
	blob := []byte("declared on the first visit")
	_, stored, raw := h.collect(payload(first.SID, first.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{uploadRef(blob, "image/png")}}), nil)
	if stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	vid := optIn(h, first.SID, "")

	h.now = h.now.Add(59 * time.Minute)
	if again := h.sessionAfter(first.SID, vid); again.SID != first.SID {
		t.Fatalf("the session was replaced within its hour by %s", again.SID)
	}
	sealed, _, _ := h.st.BundleOf(ctx, first.SID)
	h.now = h.now.Add(time.Minute)
	h.openConn(0x1a1a)
	late := payload(first.SID, stored.Nonce, payloadOpts{payloadID: uuid(2), signals: []string{"env.navigator"}})
	if status, _, raw := h.collect(late, h.cookie(first.SID)); status != http.StatusRequestEntityTooLarge || !strings.Contains(string(raw), "session-full") {
		t.Errorf("a payload after the hour = %d %s", status, raw)
	}
	if r := h.do(http.MethodPut, "/blobs/"+store.Digest(blob), blob, h.cookie(first.SID)); r.status != http.StatusRequestEntityTooLarge || !bytes.Contains(r.body, []byte("session-full")) {
		t.Errorf("an upload after the hour = %d %s", r.status, r.body)
	}
	if r := h.do(http.MethodPost, "/plan", planRequest(t, first.SID, h.nonce(first.SID), "", exampleEnv), nil); r.status != http.StatusOK {
		t.Errorf("a plan with the open nonce = %d %s", r.status, r.body)
	}
	if _, err := h.svc.RebuildBundle(ctx, first.SID); err != nil {
		t.Fatal(err)
	}
	if now, _, _ := h.st.BundleOf(ctx, first.SID); now != sealed {
		t.Error("the bundle of the visit changed after it was over")
	}

	second := h.sessionAfter(first.SID, vid)
	if second.SID == first.SID || !slices.Equal(second.Replaced, []string{first.SID}) {
		t.Fatalf("the next visit = %+v", second)
	}
	if c, _ := h.st.Contribution(ctx, second.SID); c {
		t.Error("the next visit is contributed without an opt-in")
	}
	if c, _ := h.st.Contribution(ctx, first.SID); !c {
		t.Error("the first visit lost its contribution")
	}
	if status, _, raw := h.collect(payload(second.SID, second.Nonce, payloadOpts{payloadID: uuid(3), signals: []string{"env.navigator"}}), nil); status != http.StatusOK {
		t.Errorf("a payload of the next visit = %d %s", status, raw)
	}

	// A lab session has no visit: it is resumed for as long as it is kept.
	lab := newHarness(t, nil)
	lab.openConn(0x0a0a)
	sess := lab.session()
	lab.now = lab.now.Add(3 * time.Hour)
	if again := lab.sessionAfter(sess.SID, ""); again.SID != sess.SID {
		t.Errorf("a lab session was replaced by %s", again.SID)
	}
}

// fullVisit is a visitor harness with a session that its page filled: room for one payload.
func fullVisit(t *testing.T) (h *harness, full SessionResponse) {
	t.Helper()
	h = demoHarness(t)
	h.svc.cfg.Limits.MaxSessionSegments = 1
	h.openConn(0x0a0a)
	return h, h.session()
}

// The cookie of a session that replaced a full one counts as the full one's holder: a page of
// the full session gets 413 session-full even when the server closed its nonce, and moves its
// payload, and its uploads are filed with the payload that declares them (contracts-api-r4-3).
func TestReplacementHoldsTheSessionItReplaced(t *testing.T) {
	ctx := context.Background()
	h, full := fullVisit(t)
	tabB := h.sessionAfter(full.SID, "")
	if err := h.st.ObserveNonce(ctx, tabB.Nonce, store.Observation{Kind: store.ObservationDNS, Signal: "net.dns.resolver", Data: json.RawMessage(`{"resolver":"192.0.2.53"}`)}); err != nil {
		t.Fatal(err)
	}
	h.now = h.now.Add(11 * time.Minute) // the probe window of tab B's nonce is over
	blob := []byte("declared in the full session")
	if _, stored, raw := h.collect(payload(full.SID, full.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{uploadRef(blob, "image/png")}}), nil); stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	next := h.sessionAfter(full.SID, "")
	if next.SID == full.SID {
		t.Fatal("the full session was resumed")
	}
	browser := h.cookie(next.SID) // all the browser holds now
	browser["Origin"] = demoOrigin
	body := payload(full.SID, tabB.Nonce, payloadOpts{payloadID: uuid(2), signals: []string{"env.navigator"}})
	if status, _, raw := h.collect(body, browser); status != http.StatusRequestEntityTooLarge || !strings.Contains(string(raw), "session-full") {
		t.Errorf("tab B's late payload = %d %s", status, raw)
	}
	stranger := h.session()
	if status, _, raw := h.collect(body, map[string]string{"Cookie": "nunchi_sid=" + h.tokens[stranger.SID], "Origin": demoOrigin}); status != http.StatusForbidden {
		t.Errorf("the same payload with another session's cookie = %d %s", status, raw)
	}

	conns := h.connIDs(full.SID)
	h.openConn(0x1a1a)
	upload := func(sid string) reply {
		return h.do(http.MethodPut, "/blobs/"+store.Digest(blob), blob, map[string]string{"Cookie": "nunchi_sid=" + h.tokens[sid], "Nunchi-Sid": full.SID})
	}
	if r := upload(stranger.SID); r.status != http.StatusCreated {
		t.Fatalf("a stranger's upload = %d %s", r.status, r.body)
	}
	if got := missing(h.manifest(full.SID)); len(got) != 1 {
		t.Errorf("a stranger's cookie filed an upload under the full session: missing %v", got)
	}
	if r := upload(next.SID); r.status != http.StatusOK {
		t.Fatalf("the upload naming the full session = %d %s", r.status, r.body)
	}
	h.sealPending()
	if got := blobFiles(h.manifest(full.SID)); !slices.Equal(got, []string{store.Digest(blob)}) {
		t.Errorf("the full session's blobs = %v", got)
	}
	if got := h.connIDs(full.SID); !slices.Equal(got, conns) {
		t.Errorf("the upload bound a connection: %v, was %v", got, conns)
	}
}

// Requests that replace one full session, at the same time or as a retry whose first answer was
// lost, all enter the same new session. Each answer's cookie works, a payload that two tabs move
// is stored once, and deleting reaches everything (contracts-api-r4-4).
func TestFullSessionHasOneReplacement(t *testing.T) {
	ctx := context.Background()
	h, full := fullVisit(t)
	if status, _, raw := h.collect(payload(full.SID, full.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}}), nil); status != http.StatusOK {
		t.Fatalf("payload = %d %s", status, raw)
	}
	h.svc.cfg.Limits.MaxSessionSegments = 8
	if err := h.st.SetSessionNotes(ctx, full.SID, map[string]string{noteFull: fullRefused}); err != nil {
		t.Fatal(err)
	}
	const tabs = 8
	answers, tokens := make([]SessionResponse, tabs), make([]string, tabs)
	var wg sync.WaitGroup
	for i := range tabs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := h.do(http.MethodPost, "/session", nil, h.cookie(full.SID))
			if r.status != http.StatusOK || json.Unmarshal(r.body, &answers[i]) != nil {
				t.Errorf("tab %d = %d %s", i, r.status, r.body)
				return
			}
			tokens[i] = (&http.Response{Header: r.header}).Cookies()[0].Value
		}()
	}
	wg.Wait()
	for i, a := range answers {
		if a.SID != answers[0].SID || a.SID == full.SID || !slices.Equal(a.Replaced, []string{full.SID}) {
			t.Fatalf("tab %d got %s replacing %v; tab 0 got %s", i, a.SID, a.Replaced, answers[0].SID)
		}
		if slices.Index(tokens, tokens[i]) != i {
			t.Errorf("tab %d has another tab's token", i)
		}
		if sid, ok, _ := h.st.TokenSession(ctx, tokens[i]); !ok || sid != a.SID {
			t.Errorf("tab %d's cookie names %q", i, sid)
		}
	}
	for i, want := range []string{"stored", "duplicate"} {
		if _, resp, raw := h.collect(payload(answers[i].SID, answers[i].Nonce, payloadOpts{payloadID: uuid(2), signals: []string{"env.navigator"}}), nil); resp.Status != want {
			t.Errorf("the payload that tab %d moves = %s, want %s", i, raw, want)
		}
	}
	// The full session itself takes nothing any more, whatever room it has.
	if status, _, raw := h.collect(payload(full.SID, h.nonce(full.SID), payloadOpts{payloadID: uuid(3), signals: []string{"env.navigator"}}), nil); status != http.StatusRequestEntityTooLarge {
		t.Errorf("a payload of the replaced session = %d %s", status, raw)
	}
	h.tokens["tab"] = tokens[tabs-1]
	if rec := h.demoCall(http.MethodDelete, "/v1/report", "tab", ""); rec.Code != http.StatusOK {
		t.Fatalf("DELETE = %d %s", rec.Code, rec.Body)
	}
	for _, sid := range []string{full.SID, answers[0].SID} {
		if exists, _ := h.svc.sessionExists(ctx, sid); exists {
			t.Errorf("DELETE left session %s", sid)
		}
	}
	for i, token := range tokens {
		if sid, ok, _ := h.st.TokenSession(ctx, token); ok {
			t.Errorf("tab %d's token still names %s", i, sid)
		}
	}
	// The replacement is gone: what comes with the old cookie replaces nothing.
	if after := h.sessionAfter(full.SID, ""); after.SID == answers[0].SID || len(after.Replaced) != 0 {
		t.Errorf("after the deletion: %+v", after)
	}
}

// A replacement that was deleted on its own is replaced again: the full session's cookie never
// leads to a session that is gone.
func TestDeletedReplacementIsReplacedAgain(t *testing.T) {
	ctx := context.Background()
	h, full := fullVisit(t)
	if err := h.st.SetSessionNotes(ctx, full.SID, map[string]string{noteFull: fullRefused}); err != nil {
		t.Fatal(err)
	}
	second := h.sessionAfter(full.SID, "")
	if err := h.svc.DeleteSession(ctx, second.SID); err != nil {
		t.Fatal(err)
	}
	third := h.sessionAfter(full.SID, "")
	if third.SID == second.SID || third.SID == full.SID || !slices.Equal(third.Replaced, []string{full.SID}) {
		t.Errorf("after the replacement was deleted: %+v", third)
	}
	if again := h.sessionAfter(full.SID, ""); again.SID != third.SID {
		t.Errorf("the next request got %s, want %s", again.SID, third.SID)
	}
}

// A bundle names the nonces that the server closed, and a browser attaches the session cookie to
// a request that any site makes, so the late payload of such a nonce is taken only from a page
// of an allowed origin (contracts-bundle-r4-4).
func TestLatePayloadNeedsAnAllowedOrigin(t *testing.T) {
	h := demoHarness(t)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	if err := h.st.ObserveNonce(ctx, sess.Nonce, store.Observation{Kind: store.ObservationDNS, Signal: "net.dns.resolver", Data: json.RawMessage(`{"resolver":"192.0.2.53"}`)}); err != nil {
		t.Fatal(err)
	}
	h.now = h.now.Add(12 * time.Minute)
	if _, err := h.svc.SweepReseals(ctx); err != nil {
		t.Fatal(err)
	}
	forged := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
	for _, origin := range []string{"", "null", "https://evil.example", "https://evil.demo.example", "http://demo.example"} {
		hdr := h.cookie(sess.SID)
		hdr["Content-Type"] = "text/plain" // no preflight
		if origin != "" {
			hdr["Origin"] = origin
		}
		if status, _, raw := h.collect(forged, hdr); status != http.StatusForbidden || !strings.Contains(string(raw), "unknown-nonce") {
			t.Errorf("from origin %q = %d %s", origin, status, raw)
		}
	}
	if segs, _ := h.st.Segments(ctx, sess.SID); len(segs) != 0 {
		t.Fatalf("%d forged segments were stored", len(segs))
	}
	hdr := h.cookie(sess.SID)
	hdr["Origin"] = demoOrigin
	if _, stored, raw := h.collect(forged, hdr); stored.Status != "stored" {
		t.Errorf("from the page itself = %s", raw)
	}
	// An open nonce proves itself: its payload needs neither cookie nor origin.
	if status, _, raw := h.collect(payload(sess.SID, h.nonce(sess.SID), payloadOpts{payloadID: uuid(2)}), nil); status != http.StatusOK {
		t.Errorf("a payload with an open nonce = %d %s", status, raw)
	}
}

// Whoever holds a bundle knows the used nonces of its payloads. A refused upload that only such
// a nonce proves changes nothing; the cookie and an open nonce do mark the blob rejected
// (contracts-api-r4-5).
func TestUsedNonceRejectsNoBlob(t *testing.T) {
	ctx := context.Background()
	for _, proof := range []string{"used", "open", "cookie"} {
		h := newHarness(t, nil)
		h.openConn(0x0a0a)
		sess := h.session()
		blob := []byte("never uploaded right")
		digest := store.Digest(blob)
		_, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{uploadRef(blob, "image/png")}}), nil)
		if stored.Status != "stored" {
			t.Fatalf("payload = %s", raw)
		}
		sealed, _, _ := h.st.BundleOf(ctx, sess.SID)
		hdr := map[string]map[string]string{
			"used":   {"Nunchi-Sid": sess.SID, "Nunchi-Nonce": sess.Nonce},
			"open":   {"Nunchi-Sid": sess.SID, "Nunchi-Nonce": stored.Nonce},
			"cookie": h.cookie(sess.SID),
		}[proof]
		want := digest + ":rejected"
		if proof == "used" {
			want = digest + ":not-received"
		}
		for name, body := range map[string][]byte{"size-mismatch": []byte("other size"), "digest-mismatch": bytes.Repeat([]byte{'x'}, len(blob))} {
			if r := h.do(http.MethodPut, "/blobs/"+digest, body, hdr); r.status != http.StatusBadRequest || !bytes.Contains(r.body, []byte(name)) {
				t.Errorf("%s: an upload with a %s = %d %s", proof, name, r.status, r.body)
			}
		}
		h.sealPending()
		if got := missing(h.manifest(sess.SID)); !slices.Equal(got, []string{want}) {
			t.Errorf("%s: missing %v, want %s", proof, got, want)
		}
		if now, _, _ := h.st.BundleOf(ctx, sess.SID); proof == "used" && now != sealed {
			t.Error("a refused upload proven by a used nonce changed the bundle")
		}
		if proof == "used" { // it still brings the right bytes
			if r := h.do(http.MethodPut, "/blobs/"+digest, blob, hdr); r.status != http.StatusCreated {
				t.Errorf("the right upload with the used nonce = %d %s", r.status, r.body)
			}
		}
	}
}

// replayed sends a replayed request as W6's harness does: X-Nunchi-Received-At on payloads only.
func (h *harness) replayed(method, path string, body []byte, hdr map[string]string) reply {
	h.t.Helper()
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	req.RemoteAddr, req.Host = "127.0.0.1:40000", "127.0.0.1:18080"
	req.Header.Set(ReplayHeader, "1")
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return reply{status: rec.Code, body: rec.Body.Bytes(), header: rec.Header()}
}

// A replayed upload carries X-Nunchi-Replay alone (contracts-envelopes-r4-2), and one that the
// original server refused is recorded as rejected again, although a used nonce proves it.
func TestReplayedUploadNeedsNoTime(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.ReplayMode = true })
	sid, nonce := "s_stored_session_04", "n_stored_nonce_0005"
	good, bad := []byte("uploaded"), []byte("refused once")
	body := payload(sid, nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{uploadRef(good, "image/png"), uploadRef(bad, "image/png")}})
	if r := h.replayed(http.MethodPost, "/collect", body, nil); r.status != http.StatusBadRequest || !bytes.Contains(r.body, []byte("bad-replay")) {
		t.Errorf("a replayed payload without its time = %d %s", r.status, r.body)
	}
	if r := h.replayed(http.MethodPost, "/collect", body, map[string]string{ReceivedAtHeader: "2026-11-30T08:00:00.250Z"}); r.status != http.StatusOK {
		t.Fatalf("replayed payload = %d %s", r.status, r.body)
	}
	proof := map[string]string{"Nunchi-Sid": sid, "Nunchi-Nonce": nonce}
	// Each upload reseals the bundle before it is answered, however many come in a minute: the
	// harness reads the bundle right after.
	h.svc.cfg.Rates.StoredPerPrefix = 1
	if r := h.replayed(http.MethodPut, "/blobs/"+store.Digest(good), good, proof); r.status != http.StatusCreated {
		t.Errorf("replayed upload = %d %s", r.status, r.body)
	}
	if got := blobFiles(h.manifest(sid)); !slices.Equal(got, []string{store.Digest(good)}) {
		t.Errorf("the bundle after the replayed upload holds %v", got)
	}
	if r := h.replayed(http.MethodPut, "/blobs/"+store.Digest(bad), []byte("wrong"), proof); r.status != http.StatusBadRequest || !bytes.Contains(r.body, []byte("size-mismatch")) {
		t.Errorf("replayed refusal = %d %s", r.status, r.body)
	}
	m := h.manifest(sid)
	if got := missing(m); !slices.Equal(got, []string{store.Digest(bad) + ":rejected"}) || !slices.Equal(blobFiles(m), []string{store.Digest(good)}) {
		t.Errorf("missing %v, files %v", got, blobFiles(m))
	}
}

// A replayed session is kept from the replay on, not from the original's start: one recorded
// long ago survives the retention sweep (contracts-envelopes-r4-3).
func TestReplayedSessionIsKeptFromTheReplay(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, func(c *Config) { c.ReplayMode, c.Origin, c.Env = true, "visitor", nil })
	const sid, received = "s_stored_session_05", "2025-01-15T08:00:00.250Z"
	replay := func(n int) {
		t.Helper()
		body := payload(sid, fmt.Sprintf("n_stored_nonce_%04d", 10+n), payloadOpts{payloadID: uuid(n), signals: []string{"env.navigator"}})
		if r := h.replayed(http.MethodPost, "/collect", body, map[string]string{ReceivedAtHeader: received}); r.status != http.StatusOK {
			t.Fatalf("replayed payload %d = %d %s", n, r.status, r.body)
		}
	}
	start := h.now
	replay(1)
	if n, err := h.svc.SweepRetention(ctx); err != nil || n != 0 {
		t.Fatalf("the sweep after the replay deleted %d sessions, %v", n, err)
	}
	h.now = h.now.Add(30 * time.Minute)
	replay(2)
	m := h.manifest(sid)
	if len(m.Segments) != 2 || m.CreatedAt != received || m.RetainUntil != formatTime(start.Add(time.Hour)) {
		t.Errorf("%d segments, createdAt %s, retainUntil %s", len(m.Segments), m.CreatedAt, m.RetainUntil)
	}
	h.now = start.Add(time.Hour)
	if n, err := h.svc.SweepRetention(ctx); err != nil || n != 1 {
		t.Errorf("the sweep at the end of the retention deleted %d sessions, %v", n, err)
	}
}

// cookieRequest is an HTTP/2 preface whose request carries n cookies, each its own field, and
// one header after them, as Chrome and Firefox send a full cookie jar.
func cookieRequest(n int) []byte {
	fields := []h2test.Header{{Name: ":method", Value: "GET"}, {Name: ":authority", Value: "lab.example"}, {Name: ":scheme", Value: "https"}, {Name: ":path", Value: "/"}}
	for i := range n {
		fields = append(fields, h2test.Header{Name: "cookie", Value: fmt.Sprintf("c%03d=%s", i, strings.Repeat("x", 95))})
	}
	fields = append(fields, h2test.Header{Name: "priority", Value: "u=0, i"})
	return h2test.Preface(h2test.Settings(1, 65536, 4, 6291456), h2test.WindowUpdate(0, 15663105), h2test.Headers(1, true, nil, 16384, fields...))
}

// tlsConn records a TLS connection with one HTTP/2 preface and binds it to a session.
func (h *harness) tlsConn(sid string, hello, preface []byte) string {
	h.t.Helper()
	ctx := context.Background()
	id := store.NewID("c")
	if err := h.st.OpenConn(ctx, store.Conn{ID: id, Transport: "tcp", Listener: "tls", Local: "198.51.100.1:443", Remote: "192.0.2.10:51000", AcceptedAt: h.now}); err != nil {
		h.t.Fatal(err)
	}
	h.capture(id, store.CaptureTLSClientHello, hello, TLSMeta{Records: []tlscap.Record{{Version: 0x0301, Length: len(hello)}}})
	h.capture(id, store.CaptureHTTP2Preface, preface, nil)
	if err := h.st.BindConn(ctx, id, sid); err != nil {
		h.t.Fatal(err)
	}
	h.now = h.now.Add(time.Second)
	return id
}

// A request with many cookies does not push its connection's record into digest form: the header
// lists are cut to fit, and say so, and SETTINGS, WINDOW_UPDATE and the pseudo-header order stay
// (contracts-bundle-r4-1, contracts-bundle-r4-5).
func TestCookiesCutOnlyTheHeaderLists(t *testing.T) {
	ctx := context.Background()
	hello := tlstest.ChromeLike(0x0a0a, 0x1a1a, nil).Message()
	for _, n := range []int{20, 100, 150, 250} {
		h := newHarness(t, nil)
		sess := h.session()
		h.tlsConn(sess.SID, hello, cookieRequest(n))
		if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
			t.Fatal(err)
		}
		all := n + 5 // the request's header fields
		frames := h.serverRecord(sess.SID, "net.http2.frames")
		block := sub(frames, "headers")
		pseudo, _ := block["pseudoHeaderOrder"].([]any)
		if len(list(frames, "settings")) != 1 || len(list(frames, "windowUpdates")) != 1 || len(pseudo) != 4 {
			t.Errorf("%d cookies: frames %v", n, frames)
		}
		count := func(obj object, name, omitted string) {
			t.Helper()
			kept, left := len(list(obj, name)), 0.0
			left, _ = num(obj, omitted)
			if kept+int(left) != all || (n == 20) != (left == 0) {
				t.Errorf("%d cookies: %d %s, %v omitted; want %d in all", n, kept, name, left, all)
			}
		}
		count(block, "fields", "fieldsOmitted")
		if n >= 100 {
			if kept := len(list(block, "fields")); kept < 30 {
				t.Errorf("%d cookies: only %d fields kept", n, kept)
			}
		}
		headers := h.serverRecord(sess.SID, "net.http.headers")
		kept := len(list(headers, "headers"))
		left, _ := num(headers, "headersOmitted")
		if kept+int(left) != all || headers["complete"] != (left == 0) || headers["method"] != "GET" {
			t.Errorf("%d cookies: %d headers, %v omitted, complete %v", n, kept, left, headers["complete"])
		}
		if n == 150 && left == 0 {
			t.Error("150 cookies of 100 bytes: net.http.headers claims to be complete")
		}
		// Only cookies are left out: the headers that fingerprints read, those after the cookies
		// among them, stay in order (contracts-bundle-r5-1).
		var names []string
		for _, pair := range list(headers, "headers") {
			if name := pair.([]any)[0].(string); name != "cookie" {
				names = append(names, name)
			}
		}
		if got := strings.Join(names, " "); got != ":method :authority :scheme :path priority" {
			t.Errorf("%d cookies: headers besides them: %s", n, got)
		}
	}
}

// The header lists keep as many items as fit: one more would not.
func TestBoundEntryKeepsWhatFits(t *testing.T) {
	var headers []any
	for i := range 400 {
		headers = append(headers, []any{"x-h", fmt.Sprintf("%03d%s", i, strings.Repeat("v", 97))})
	}
	entry := map[string]any{"connId": "c_1", "complete": true, "headers": headers, "headersOmitted": asJSON(7)}
	got := boundEntry("net.http.headers", entry)
	kept := got["headers"].([]any)
	size := func(e map[string]any) int { data, _ := json.Marshal(e); return len(data) }
	if size(got) > MaxConnEntryBytes || size(got) < MaxConnEntryBytes-120 {
		t.Errorf("%d headers take %d bytes", len(kept), size(got))
	}
	if got["headersOmitted"] != 7+400-len(kept) || got["complete"] != false || len(headers) != 400 || entry["complete"] != true {
		t.Errorf("headersOmitted %v, complete %v", got["headersOmitted"], got["complete"])
	}
	if big := boundEntry("net.http.headers", map[string]any{"connId": "c_1", "target": strings.Repeat("/", MaxConnEntryBytes), "headers": headers}); !isDigested(big) {
		t.Error("an entry too large without its headers is not in digest form")
	}
}

// An entry in digest form counts as not observed: it is never the primary connection, and a
// signal without any other entry has no record (contracts-bundle-r4-1).
func TestDigestedEntryIsNotObserved(t *testing.T) {
	ctx := context.Background()
	suites := make([]uint16, 30000)
	for i := range suites {
		suites[i] = uint16(i)
	}
	crafted := tlstest.Hello{Version: 0x0303, CipherSuites: suites}.Message()
	normal := tlstest.ChromeLike(0x0a0a, 0x1a1a, nil).Message()
	h := demoHarness(t)
	sess := h.session()
	first := h.tlsConn(sess.SID, crafted, h2test.Chrome())
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Fatal(err)
	}
	if rec := h.serverRecord(sess.SID, "net.tls.clienthello"); rec != nil {
		t.Errorf("only a digest form, yet a record: %v", rec)
	}
	if rec := h.serverRecord(sess.SID, "net.http2.frames"); rec["connId"] != first {
		t.Errorf("the connection's other record: %v", rec["connId"])
	}
	if d, _ := at(h.report(sess.SID), "network", "tls", "detail").(string); !strings.Contains(d, "too large") {
		t.Errorf("the report says %q", d)
	}
	second := h.tlsConn(sess.SID, normal, h2test.Chrome())
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Fatal(err)
	}
	rec := h.serverRecord(sess.SID, "net.tls.clienthello")
	conns := list(rec, "connections")
	if rec["connId"] != second || rec["$digest"] != nil || len(conns) != 2 {
		t.Fatalf("primary %v of %d connections, want %s", rec["connId"], len(conns), second)
	}
	if e, _ := conns[0].(map[string]any); e["connId"] != first || e["$digest"] == nil {
		t.Errorf("the first connection's entry = %v", e)
	}
}
