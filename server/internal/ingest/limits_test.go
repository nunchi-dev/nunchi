package ingest

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Review findings server-ingest-api-4 and cross-derivation-path-6: a session's payloads, bytes
// and connections are bounded, resuming it is rate-limited, and a request that shows nothing new
// records nothing twice.

func TestSessionPayloadLimits(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Limits = DefaultLimits()
		c.Limits.MaxSessionSegments = 2
	})
	h.openConn(0x0a0a)
	sess := h.session()
	nonce := sess.Nonce
	for i := 1; i <= 2; i++ {
		status, resp, raw := h.collect(payload(sess.SID, nonce, payloadOpts{payloadID: uuid(i), signals: []string{"env.navigator"}}), nil)
		if status != http.StatusOK {
			t.Fatalf("payload %d = %d %s", i, status, raw)
		}
		nonce = resp.Nonce
	}
	if status, _, raw := h.collect(payload(sess.SID, nonce, payloadOpts{payloadID: uuid(3)}), nil); status != http.StatusRequestEntityTooLarge || !strings.Contains(string(raw), "session-full") {
		t.Errorf("a payload past the segment limit = %d %s", status, raw)
	}
	// A repeat of a stored payload is still a duplicate, not a refusal.
	if _, resp, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}}), nil); resp.Status != "duplicate" {
		t.Errorf("a repeat at the limit = %s", raw)
	}

	small := newHarness(t, func(c *Config) {
		c.Limits = DefaultLimits()
		c.Limits.MaxSessionBytes = 64
	})
	small.openConn(0x0a0a)
	s2 := small.session()
	if status, _, raw := small.collect(payload(s2.SID, s2.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}}), nil); status != http.StatusRequestEntityTooLarge {
		t.Errorf("a payload past the byte limit = %d %s", status, raw)
	}
}

func TestSessionConnectionLimit(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Limits = DefaultLimits()
		c.Limits.MaxSessionConns = 2
	})
	h.openConn(0x0a0a)
	sess := h.session()
	// A request that names the session without POST /session binds no connection past the limit.
	for i := 0; i < 3; i++ {
		h.openConn(0x0a0a)
		if p := h.plan(sess.SID, sess.Nonce, "", exampleEnv); p.PlanID == "" {
			t.Fatalf("plan %d was refused", i)
		}
	}
	if n := len(h.connIDs(sess.SID)); n != 2 {
		t.Errorf("bound connections = %d, want the limit of 2", n)
	}
	// POST /session on a connection that the session cannot take starts a new session, so the
	// page's connection is captured (TestFullSessionIsReplaced).
	third := h.openConn(0x0a0a)
	var next SessionResponse
	r := h.do(http.MethodPost, "/session", nil, h.cookie(sess.SID))
	r.decode(t, &next)
	if r.status != http.StatusOK || next.SID == sess.SID {
		t.Fatalf("POST /session on a third connection = %d %s", r.status, r.body)
	}
	if ids := h.connIDs(next.SID); !slices.Equal(ids, []string{third}) {
		t.Errorf("the new session's connections = %v, want %s", ids, third)
	}
	// Once replaced, the full session is not resumed, also not on a connection that it holds: the
	// cookie leads to the session that replaced it.
	replacement := next.SID
	h.connID = h.connIDs(sess.SID)[0]
	r = h.do(http.MethodPost, "/session", nil, h.cookie(sess.SID))
	r.decode(t, &next)
	if r.status != http.StatusOK || next.SID != replacement {
		t.Errorf("POST /session on a bound connection = %d %s, want %s", r.status, r.body, replacement)
	}
}

// Until it is replaced, a session that holds its maximum of connections is resumed on one that it
// holds.
func TestFullConnectionsResumeOnABoundOne(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Limits = DefaultLimits()
		c.Limits.MaxSessionConns = 1
	})
	h.openConn(0x0a0a)
	sess := h.session()
	if again := h.sessionAfter(sess.SID, ""); again.SID != sess.SID {
		t.Errorf("POST /session on the bound connection started %s", again.SID)
	}
}

// sessionAfter sends POST /session with a session's cookie (and a visitor cookie, when vid is
// set) and records the token of the session it answers with.
func (h *harness) sessionAfter(sid, vid string) SessionResponse {
	h.t.Helper()
	cookies := "nunchi_sid=" + h.tokens[sid]
	if vid != "" {
		cookies += "; " + FirstPartyCookie + "=" + vid
	}
	r := h.do(http.MethodPost, "/session", nil, map[string]string{"Cookie": cookies})
	if r.status != http.StatusOK {
		h.t.Fatalf("POST /session = %d %s", r.status, r.body)
	}
	var s SessionResponse
	r.decode(h.t, &s)
	for _, c := range (&http.Response{Header: r.header}).Cookies() {
		if c.Name == "nunchi_sid" {
			h.tokens[s.SID] = c.Value
		}
	}
	return s
}

// fill sends payloads to a session until one is refused as session-full, and returns the body
// of the refused one.
// storedSize is what a payload stores, the unit of the network's storage budget.
func (h *harness) storedSize(body []byte) int64 { return h.prepared(body).size }

// countedSize is a payload's size as the session limits count it (store.Segment.Bytes).
func (h *harness) countedSize(body []byte) int64 { return h.prepared(body).bodySize }

func (h *harness) prepared(body []byte) *preparedPayload {
	h.t.Helper()
	var p contract.CollectPayload
	if err := json.Unmarshal(body, &p); err != nil {
		h.t.Fatal(err)
	}
	pp, err := h.svc.preparePayload(context.Background(), &p, body, h.now)
	if err != nil {
		h.t.Fatal(err)
	}
	return pp
}

func (h *harness) fill(sess SessionResponse) []byte {
	h.t.Helper()
	nonce := sess.Nonce
	for i := 1; i <= 8; i++ {
		body := payload(sess.SID, nonce, payloadOpts{payloadID: uuid(i), signals: []string{"env.navigator"}})
		status, resp, raw := h.collect(body, nil)
		switch {
		case status == http.StatusRequestEntityTooLarge && strings.Contains(string(raw), "session-full"):
			return body
		case status != http.StatusOK:
			h.t.Fatalf("payload %d = %d %s", i, status, raw)
		}
		nonce = resp.Nonce
	}
	h.t.Fatal("the session never filled")
	return nil
}

// After 413 session-full the page is not stuck: POST /session with the full session's cookie
// starts a new session, with a new id and a new token, and the page sends its payload there
// (review finding contracts-api-r2-1).
func TestFullSessionIsReplaced(t *testing.T) {
	limits := func(c *Config) {
		c.Limits = DefaultLimits()
		c.Limits.MaxSessionSegments = 2
	}
	ctx := context.Background()

	t.Run("a visit that is not contributed", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { limits(c); c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin} })
		h.openConn(0x0a0a)
		old := h.session()
		tabB := h.sessionAfter(old.SID, "") // a second tab of the session, with a nonce of its own
		if tabB.SID != old.SID {
			t.Fatalf("the second tab got session %s", tabB.SID)
		}
		h.fill(old)
		// A session with room is resumed as before; the full one is not.
		next := h.sessionAfter(old.SID, "")
		if next.SID == old.SID || h.tokens[next.SID] == h.tokens[old.SID] || next.Nonce == "" {
			t.Fatalf("POST /session after session-full = %+v", next)
		}
		if status, _, raw := h.collect(payload(next.SID, next.Nonce, payloadOpts{payloadID: uuid(3), signals: []string{"env.navigator"}}), nil); status != http.StatusOK {
			t.Errorf("the payload in the new session = %d %s", status, raw)
		}
		if again := h.sessionAfter(next.SID, ""); again.SID != next.SID {
			t.Errorf("the new session was not resumed: %s", again.SID)
		}
		// The full session stays for its own retention (review finding contracts-api-r3-2): the
		// other tab, which still names it, gets 413 session-full and moves too, and the payloads
		// that the first tab stored in it stay.
		status, _, raw := h.collect(payload(old.SID, tabB.Nonce, payloadOpts{payloadID: uuid(90), mode: "delta", signals: []string{"env.navigator"}}), nil)
		if status != http.StatusRequestEntityTooLarge || !strings.Contains(string(raw), "session-full") {
			t.Errorf("the other tab's payload = %d %s", status, raw)
		}
		if segs, _ := h.st.Segments(ctx, old.SID); len(segs) != 2 {
			t.Errorf("the full session holds %d payloads", len(segs))
		}
		if _, ok, _ := h.st.BundleOf(ctx, old.SID); !ok {
			t.Error("the full session's bundle is gone")
		}
		// The new session records the one it replaced: deleting it deletes both, so DELETE
		// /v1/report with the new cookie leaves nothing of the visit behind.
		if rec := h.demoCall(http.MethodDelete, "/v1/report", next.SID, ""); rec.Code != http.StatusOK {
			t.Fatalf("DELETE = %d %s", rec.Code, rec.Body)
		}
		for _, sid := range []string{old.SID, next.SID} {
			if _, ok, _ := h.st.Session(ctx, sid); ok {
				t.Errorf("DELETE left session %s", sid)
			}
		}
		items, _, _ := h.st.Feed(ctx, "", 1000)
		if !slices.ContainsFunc(items, func(it store.FeedItem) bool { return it.SID == old.SID && it.Type == store.FeedDeleted }) {
			t.Error("no tombstone for the full session in the bundle feed")
		}
	})

	t.Run("a contributed visit", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { limits(c); c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin} })
		h.openConn(0x0a0a)
		old := h.session()
		h.fill(old)
		vid := optIn(h, old.SID, "")
		next := h.sessionAfter(old.SID, vid)
		if next.SID == old.SID {
			t.Fatal("the full session was resumed")
		}
		// The contribution stays for its retention, and the visitor cookie reaches it as before.
		if c, _ := h.st.Contribution(ctx, old.SID); !c {
			t.Fatal("the contributed session lost its contribution")
		}
		if _, ok, _ := h.st.BundleOf(ctx, old.SID); !ok {
			t.Fatal("the contributed session's bundle was deleted")
		}
		doc := h.reportWithVisitor(next.SID, vid)
		if n, _ := at(doc, "storage", "earlierContributions", "sessions").(float64); n != 1 {
			t.Errorf("earlierContributions = %v, want the full session", at(doc, "storage", "earlierContributions"))
		}
		if at(doc, "storage", "contributing") != false {
			t.Errorf("the new session is contributed without an opt-in: %v", at(doc, "storage"))
		}
		if rec := h.demoCallVisitor(http.MethodDelete, "/v1/report", next.SID, vid, ""); rec.Code != http.StatusOK {
			t.Fatalf("DELETE = %d %s", rec.Code, rec.Body)
		}
		for _, sid := range []string{old.SID, next.SID} {
			if _, ok, _ := h.st.Session(ctx, sid); ok {
				t.Errorf("DELETE left session %s", sid)
			}
		}
	})

	// A session that still has room, but not for the payload it was sent, counts as full from
	// that refusal on: the page that calls POST /session was just told to.
	t.Run("a session that refused a payload", func(t *testing.T) {
		h := newHarness(t, nil)
		h.openConn(0x0a0a)
		old := h.session()
		body := payload(old.SID, old.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
		h.svc.cfg.Limits.MaxSessionBytes = h.countedSize(body) + 64 // one such payload fits, a second does not
		_, stored, raw := h.collect(body, nil)
		if stored.Status != "stored" {
			t.Fatalf("payload 1 = %s", raw)
		}
		if again := h.sessionAfter(old.SID, ""); again.SID != old.SID {
			t.Fatalf("a session with room left was replaced by %s", again.SID)
		}
		second := payload(old.SID, stored.Nonce, payloadOpts{payloadID: uuid(2), signals: []string{"env.navigator"}})
		if status, _, raw := h.collect(second, nil); status != http.StatusRequestEntityTooLarge || !strings.Contains(string(raw), "session-full") {
			t.Fatalf("payload 2 = %d %s", status, raw)
		}
		if next := h.sessionAfter(old.SID, ""); next.SID == old.SID {
			t.Error("the session that answered session-full was resumed")
		}
	})

	t.Run("a lab session", func(t *testing.T) {
		h := newHarness(t, limits)
		h.openConn(0x0a0a)
		old := h.session()
		refused := h.fill(old)
		next := h.sessionAfter(old.SID, "")
		if next.SID == old.SID {
			t.Fatal("the full session was resumed")
		}
		if n := len(h.manifest(old.SID).Segments); n != 2 {
			t.Errorf("the lab session's bundle holds %d segments, want its 2", n)
		}
		// The refused payload itself names the full session, and stays refused there.
		if status, _, raw := h.collect(refused, nil); status != http.StatusRequestEntityTooLarge {
			t.Errorf("the refused payload again = %d %s", status, raw)
		}
	})
}

// Payloads that arrive together cannot take the last place twice.
func TestConcurrentPayloadsKeepTheSegmentLimit(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Limits = DefaultLimits()
		c.Limits.MaxSessionSegments = 1
	})
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	const pages = 8
	results := make(chan error, pages)
	start := make(chan struct{})
	var docs []string
	for i := 1; i <= pages; i++ {
		nonce := h.nonce(sess.SID)
		body := payload(sess.SID, nonce, payloadOpts{payloadID: uuid(i), signals: []string{"env.navigator"}})
		var p contract.CollectPayload
		if err := json.Unmarshal(body, &p); err != nil {
			t.Fatal(err)
		}
		if c, err := h.st.ClaimPayload(ctx, sess.SID, p.PayloadID, nonce, true); err != nil || c != store.Claimed {
			t.Fatalf("claim %d: %v %v", i, c, err)
		}
		pp, err := h.svc.preparePayload(ctx, &p, body, h.now)
		if err != nil {
			t.Fatal(err)
		}
		docs = append(docs, store.Digest(pp.doc))
		go func() {
			<-start
			_, _, err := h.svc.acceptClaimed(ctx, &p, pp, false)
			results <- err
		}()
	}
	close(start)
	stored := 0
	for i := 0; i < pages; i++ {
		if err := <-results; err == nil {
			stored++
		} else if !isSessionFull(err) {
			t.Errorf("a payload past the limit = %v", err)
		}
	}
	if segs, _ := h.st.Segments(ctx, sess.SID); stored != 1 || len(segs) != 1 {
		t.Errorf("stored %d payloads, %d segments; the limit is 1", stored, len(segs))
	}
	// A refused payload wrote nothing: only the stored one's document is in the blob store.
	kept := 0
	for _, d := range docs {
		if ok, _ := h.st.Blobs().Has(ctx, d); ok {
			kept++
		}
	}
	if kept != 1 {
		t.Errorf("%d payload documents were written for 1 stored payload", kept)
	}
}

func TestSessionResumeLimit(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Rates = DefaultRates()
		c.Rates.SessionPerSession = 2
	})
	h.openConn(0x0a0a)
	sess := h.session()
	codes := []int{}
	for i := 0; i < 3; i++ {
		codes = append(codes, h.do(http.MethodPost, "/session", nil, h.cookie(sess.SID)).status)
	}
	if codes[0] != http.StatusOK || codes[1] != http.StatusOK || codes[2] != http.StatusTooManyRequests {
		t.Errorf("resumes = %v", codes)
	}
}

// The first-party id a visitor cookie carries is recorded once per session.
func TestFirstPartyIDRecordedOnce(t *testing.T) {
	h := demoHarness(t)
	ctx := context.Background()
	sid := h.visitBrowser(1)
	vid := optIn(h, sid, "")
	for i := 0; i < 3; i++ {
		h.do(http.MethodPost, "/session", nil, map[string]string{"Cookie": "nunchi_sid=" + h.tokens[sid] + "; " + FirstPartyCookie + "=" + vid})
	}
	log, err := h.svc.visitorLog(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}
	if len(log) != 1 || log[0].ID != visitorID(vid) {
		t.Errorf("first-party ids = %+v, want one", log)
	}
	f, _ := fileEntry(h.manifest(sid), "network/first-party.jsonl")
	if lines, _ := h.st.Blobs().Get(ctx, f.SHA256); bytes.Count(lines, []byte{10}) != 1 {
		t.Errorf("network/first-party.jsonl = %q, want one line", lines)
	}
}

// A signal whose last result failed or timed out is asked for again; only a value makes it fresh
// (review finding cross-payload-path-8).
func TestFailedResultsStayDue(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	first := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
	var records []map[string]any
	for _, id := range first.Collect {
		r := record(id, map[string]any{"x": 1})
		r["ctx"], r["v"] = "window", h.svc.registry[id].Version
		switch id {
		case "env.screen":
			r["ok"], r["raw"], r["err"] = false, nil, map[string]any{"name": "Error", "message": "boom"}
		case "env.intl":
			r["ok"], r["raw"], r["err"], r["timedOut"] = false, nil, map[string]any{"name": "TimeoutError", "message": "late"}, true
		}
		records = append(records, r)
	}
	body := payloadWith(sess.SID, sess.Nonce, uuid(1), records)
	status, stored, raw := h.collect(body, nil)
	if status != http.StatusOK {
		t.Fatalf("payload = %d %s", status, raw)
	}
	next := h.plan(sess.SID, stored.Nonce, first.PlanID, exampleEnv)
	if next.Mode != "delta" || !slices.Contains(next.Collect, "env.screen") || !slices.Contains(next.Collect, "env.intl") || slices.Contains(next.Collect, "env.navigator") {
		t.Errorf("plan after a failure and a timeout = %+v", next)
	}
}

// Every POST /session answer names the full sessions that its session replaced and that are
// still kept, oldest first, so a page knows which session's kept payloads may move into it
// (sdk-core-r4-1). A session started without a cookie or after a deletion replaced none.
func TestSessionAnswerNamesWhatItReplaced(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Limits = DefaultLimits()
		c.Limits.MaxSessionSegments = 2
		c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin}
	})
	h.openConn(0x0a0a)
	if r := h.do(http.MethodPost, "/session", nil, nil); r.status != http.StatusOK || !bytes.Contains(r.body, []byte(`"replaced":[]`)) {
		t.Fatalf("a first session = %d %s", r.status, r.body)
	}
	first := h.session()
	h.fill(first)
	second := h.sessionAfter(first.SID, "")
	if !slices.Equal(second.Replaced, []string{first.SID}) {
		t.Errorf("the rotation answers replaced %v", second.Replaced)
	}
	if again := h.sessionAfter(second.SID, ""); again.SID != second.SID || !slices.Equal(again.Replaced, []string{first.SID}) {
		t.Errorf("a resume of the new session answers %s, replaced %v", again.SID, again.Replaced)
	}
	h.fill(second)
	third := h.sessionAfter(second.SID, "")
	if !slices.Equal(third.Replaced, []string{first.SID, second.SID}) {
		t.Errorf("the second rotation answers replaced %v", third.Replaced)
	}
	if fresh := h.session(); len(fresh.Replaced) != 0 {
		t.Errorf("a session without a cookie answers replaced %v", fresh.Replaced)
	}
	// Deleting the newest session deletes the ones it replaced; what comes next replaced nothing.
	if rec := h.demoCall(http.MethodDelete, "/v1/report", third.SID, ""); rec.Code != http.StatusOK {
		t.Fatalf("DELETE = %d %s", rec.Code, rec.Body)
	}
	if after := h.sessionAfter(third.SID, ""); after.SID == third.SID || len(after.Replaced) != 0 {
		t.Errorf("a session after the deletion = %s, replaced %v", after.SID, after.Replaced)
	}
}
