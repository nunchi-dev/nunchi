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
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Regression tests for the fifth review round of the ingest service.

// Opting out of a session that never contributed changes nothing, and so costs nothing. A real
// withdrawal takes effect at once; only its reseal waits for the storage budget
// (server-ingest-api-4).
func TestOptOutWritesNoBundleInVain(t *testing.T) {
	ctx := context.Background()
	var cb *writeCountingBlobs
	h := newHarnessOver(t, func(c *Config) {
		c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin}
		c.Rates = DefaultRates()
	}, func(mem *store.MemoryBlobs, _ func() time.Time) store.Blobs {
		cb = &writeCountingBlobs{Blobs: mem}
		return cb
	})
	start := h.now
	h.openConn(0x0a0a)
	sess := h.session()
	optOut := func() {
		t.Helper()
		if rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sess.SID, `{"contribute":false}`); rec.Code != http.StatusOK {
			t.Fatalf("opt-out = %d %s", rec.Code, rec.Body)
		}
	}
	items := func() (n int) {
		list, _, _ := h.st.Feed(ctx, "", 1000)
		for _, it := range list {
			if it.Type == store.FeedContribution {
				n++
			}
		}
		return n
	}
	written := cb.written
	for range 5 {
		h.openConn(0x0a0a)
		h.sessionAfter(sess.SID, "") // binds the connection; the reseal waits for the sweep
		optOut()
	}
	if cb.written != written || items() != 0 {
		t.Errorf("opting out without a contribution wrote %d bytes and %d feed items", cb.written-written, items())
	}

	vid := optIn(h, sess.SID, "")
	if until, _, _ := h.st.RetainUntil(ctx, sess.SID); !until.Equal(start.Add(30 * 24 * time.Hour)) {
		t.Fatalf("contributed until %v", until)
	}
	h.svc.cfg.Rates.StoredPerPrefix = 1 // spent
	manifests := cb.manifests
	optOut()
	if c, _ := h.st.Contribution(ctx, sess.SID); c {
		t.Error("the contribution stands")
	}
	if until, _, _ := h.st.RetainUntil(ctx, sess.SID); !until.Equal(start.Add(time.Hour)) {
		t.Errorf("after the opt-out it is kept until %v", until)
	}
	if cb.manifests != manifests || items() != 2 {
		t.Errorf("%d bundles and %d feed items; want none past the budget, and 2", cb.manifests-manifests, items())
	}
	if got := h.manifest(sess.SID).RetainUntil; got != formatTime(start.Add(30*24*time.Hour)) {
		t.Errorf("the bundle was resealed: retainUntil %s", got)
	}
	h.svc.cfg.Rates.StoredPerPrefix = 1 << 30
	h.now = h.now.Truncate(time.Hour).Add(time.Hour - time.Second)
	h.sealPending()
	if got := h.manifest(sess.SID).RetainUntil; got != formatTime(start.Add(time.Hour)) {
		t.Errorf("after the budget's window the bundle says retainUntil %s", got)
	}
	_ = vid

	// An opt-out that failed before the retention changed is completed by the next one.
	h2 := demoHarness(t)
	sid := h2.visitBrowser(1)
	kept := h2.now.Add(time.Hour)
	optIn(h2, sid, "")
	if err := h2.st.SetContribution(ctx, sid, false); err != nil {
		t.Fatal(err)
	}
	if rec := h2.demoCall(http.MethodPut, "/v1/report/contribution", sid, `{"contribute":false}`); rec.Code != http.StatusOK {
		t.Fatalf("opt-out again = %d %s", rec.Code, rec.Body)
	}
	if until, _, _ := h2.st.RetainUntil(ctx, sid); !until.Equal(kept) {
		t.Errorf("after the repeated opt-out it is kept until %v, want %v", until, kept)
	}
}

// A request that outlives its connection leaves nothing in memory for it (server-ingest-api-r5-1).
func TestClosedConnectionIsForgotten(t *testing.T) {
	h := newHarness(t, nil)
	id := h.openConn(0x0a0a)
	first := h.session()
	if !h.svc.bound[id][first.SID] {
		t.Error("an open connection's binding is not remembered")
	}
	for range maxTrackedSessions + 10 {
		h.session()
	}
	if n := len(h.svc.bound[id]); n > maxTrackedSessions {
		t.Errorf("%d sessions are remembered for one connection", n)
	}
	h.svc.ForgetConn(id)
	late := h.session() // its handler ends after the connection closed
	if len(h.svc.bound) != 0 {
		t.Errorf("after the connection closed %v is remembered", h.svc.bound)
	}
	if got := h.connIDs(late.SID); !slices.Equal(got, []string{id}) {
		t.Errorf("the late session's connections = %v", got)
	}
}

// An upload that ends after its session was deleted binds nothing to it (server-ingest-api-r5-2).
func TestUploadAfterDeletionBindsNothing(t *testing.T) {
	ctx := context.Background()
	var lb *leavingBlobs
	h := newHarnessOver(t, nil, func(mem *store.MemoryBlobs, _ func() time.Time) store.Blobs {
		lb = &leavingBlobs{Blobs: mem}
		return lb
	})
	h.openConn(0x0a0a)
	sess := h.session()
	conn := h.openConn(0x1a1a) // the upload's own
	lb.leave = func() {
		lb.leave = nil
		if err := h.svc.DeleteSession(ctx, sess.SID); err != nil {
			t.Error(err)
		}
	}
	blob := []byte("on its way while the visitor deletes")
	if r := h.do(http.MethodPut, "/blobs/"+store.Digest(blob), blob, h.cookie(sess.SID)); r.status != http.StatusCreated {
		t.Errorf("upload = %d %s", r.status, r.body)
	}
	if ids := h.connIDs(sess.SID); len(ids) != 0 {
		t.Errorf("the deleted session has connections %v", ids)
	}
	if rec, ok, _ := h.st.ConnRecord(ctx, conn); !ok || len(rec.Sessions) != 0 {
		t.Errorf("the connection serves %v", rec.Sessions)
	}
	h.now = h.now.Add(11 * time.Minute)
	if _, ok, _ := h.st.ConnRecord(ctx, conn); ok {
		t.Error("the connection is kept for the deleted session")
	}
}

// What the analysis worker reads is its input: a first refused observation, or a CSS probe load,
// puts an analysed session back on the list (server-ingest-api-r5-3, contracts-api-r5-1).
func TestNetworkFilesAreAnalysisInputs(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	inputs := func() string {
		t.Helper()
		if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
			t.Fatal(err)
		}
		digest, err := AnalysisInputs(h.manifest(sess.SID))
		if err != nil {
			t.Fatal(err)
		}
		return digest
	}
	seen := []string{inputs()}
	big := store.Observation{Kind: store.ObservationDNS, Data: []byte(`{"pad":"` + strings.Repeat("p", store.MaxObservationBytes) + `"}`)}
	if err := h.st.ObserveSession(ctx, sess.SID, big); err == nil {
		t.Fatal("the observation was stored")
	}
	seen = append(seen, inputs())
	if seen[0] == seen[1] {
		t.Error("a dropped observation changes no input")
	}
	m := h.manifest(sess.SID)
	for _, path := range []string{"network/css-probes.jsonl", "network/tls.jsonl"} {
		changed := *m
		changed.Files = slices.Clone(m.Files)
		i := slices.IndexFunc(changed.Files, func(f contract.FileEntry) bool { return f.Path == path })
		if i < 0 {
			changed.Files = append(changed.Files, contract.FileEntry{Path: path, SHA256: store.Digest(nil)})
		} else {
			changed.Files[i].SHA256 = store.Digest(nil)
		}
		digest, _ := AnalysisInputs(&changed)
		if (digest != seen[1]) != (path == "network/css-probes.jsonl") {
			t.Errorf("%s: the inputs changed: %v", path, digest != seen[1])
		}
	}
}

// A session that the server replaced did not clear the browser's storage (server-ingest-api-r5-4).
func TestReplacedSessionIsTheSameStorage(t *testing.T) {
	ctx := context.Background()
	h, full := fullVisit(t)
	if err := h.st.SetSessionNotes(ctx, full.SID, map[string]string{noteFull: fullRefused}); err != nil {
		t.Fatal(err)
	}
	next := h.sessionAfter(full.SID, "")
	saved := store.RevisitTest{SessionDigest: digestOf(full.SID)}
	for sid, same := range map[string]bool{full.SID: true, next.SID: true, h.session().SID: false} {
		changed, _ := h.svc.compareRevisit(ctx, saved, printOf{}, sid)["changed"].(object)
		if changed["storageCleared"] != !same {
			t.Errorf("session %s: storageCleared %v", sid, changed["storageCleared"])
		}
	}
}

// The window's outcome of a signal decides when there is one, whatever a worker reports after it
// (server-ingest-api-r5-5).
func TestWindowOutcomeDecides(t *testing.T) {
	for _, tc := range []struct {
		window, worker bool // whether each record succeeded
		only           string
		due            bool
	}{
		{true, false, "", false}, {false, true, "", true},
		{false, false, "worker", true}, {true, true, "worker", false},
	} {
		for _, workerFirst := range []bool{false, true} {
			h := newHarness(t, nil)
			h.openConn(0x0a0a)
			sess := h.session()
			first := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
			var records []map[string]any
			add := func(ctx string, ok bool) {
				if tc.only != "" && tc.only != ctx {
					return
				}
				r := record("render.canvas2d", map[string]any{"x": 1})
				r["ctx"] = ctx
				for _, m := range h.svc.eligible {
					if m.ID == "render.canvas2d" {
						r["v"] = m.Version
					}
				}
				if !ok {
					r["ok"], r["raw"], r["err"] = false, nil, map[string]any{"name": "Error", "message": "boom"}
				}
				records = append(records, r)
			}
			if workerFirst {
				add("worker", tc.worker)
				add("window", tc.window)
			} else {
				add("window", tc.window)
				add("worker", tc.worker)
			}
			_, stored, raw := h.collect(payloadWith(sess.SID, sess.Nonce, uuid(1), records), nil)
			if stored.Status != "stored" {
				t.Fatalf("payload = %s", raw)
			}
			next := h.plan(sess.SID, stored.Nonce, first.PlanID, exampleEnv)
			if got := slices.Contains(next.Collect, "render.canvas2d"); got != tc.due {
				t.Errorf("%+v, worker first %v: due %v", tc, workerFirst, got)
			}
		}
	}
}

// POST /session sets the session cookie, so a page of a site that is not allowed gets none: it
// would replace the visitor's session (contracts-api-r5-2).
func TestSessionNeedsAnAllowedOrigin(t *testing.T) {
	h := demoHarness(t)
	h.openConn(0x0a0a)
	for origin, allowed := range map[string]bool{
		"": true, demoOrigin: true, "https://api.example": true, "http://API.example": true,
		"null": false, "https://evil.example": false, "https://api.example.evil.example": false, "https://evil.example/https://api.example": false,
	} {
		req := httptest.NewRequest(http.MethodPost, "https://api.example/session", bytes.NewReader(nil))
		req.RemoteAddr = "192.0.2.10:51000"
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		cookies := len(rec.Result().Cookies())
		if allowed && (rec.Code != http.StatusOK || cookies != 1) || !allowed && (rec.Code != http.StatusForbidden || cookies != 0 || !strings.Contains(rec.Body.String(), "origin-not-allowed")) {
			t.Errorf("from %q = %d, %d cookies, %s", origin, rec.Code, cookies, rec.Body)
		}
	}
}

// Over HTTP/1 the Cookie header is shortened before any other header goes, and only when that is
// not enough do headers go from the end of the list (contracts-bundle-r5-1).
func TestLongCookieHeaderIsShortened(t *testing.T) {
	entry := func(cookie string, others int) map[string]any {
		headers := []any{[]any{"Host", "lab.example"}, []any{"Cookie", cookie}}
		for i := range others {
			headers = append(headers, []any{fmt.Sprintf("X-%03d", i), strings.Repeat("v", 90)})
		}
		return map[string]any{"connId": "c_1", "protocol": "HTTP/1.1", "complete": true, "headers": append(headers, []any{"Priority", "u=0"})}
	}
	size := func(e map[string]any) int { data, _ := json.Marshal(e); return len(data) }

	got := boundEntry("net.http.headers", entry(strings.Repeat("a=é; ", 5000), 3))
	headers := got["headers"].([]any)
	cookie := headers[1].([]any)[1].(string)
	if len(headers) != 6 || headers[5].([]any)[0] != "Priority" || got["headersOmitted"] != nil || got["complete"] != false {
		t.Errorf("%d headers, omitted %v, complete %v", len(headers), got["headersOmitted"], got["complete"])
	}
	if cut := got["cookieBytesOmitted"]; cut != len(strings.Repeat("a=é; ", 5000))-len(cookie) || cookie != strings.ToValidUTF8(cookie, "") || !strings.HasPrefix(cookie, "a=é; a=é") {
		t.Errorf("the cookie has %d bytes, %v omitted", len(cookie), cut)
	}
	if n := size(got); n > MaxConnEntryBytes || n < MaxConnEntryBytes-8 {
		t.Errorf("the entry takes %d bytes", n)
	}

	got = boundEntry("net.http.headers", entry("a=1", 300))
	headers = got["headers"].([]any)
	if c := headers[1].([]any); c[0] != "Cookie" || c[1] != "" || got["cookieBytesOmitted"] != 3 || got["headersOmitted"] != 303-len(headers) {
		t.Errorf("cookie %v, %v bytes and %v headers omitted of %d", c, got["cookieBytesOmitted"], got["headersOmitted"], len(headers))
	}
	if last := headers[len(headers)-1].([]any)[0]; last != fmt.Sprintf("X-%03d", len(headers)-3) || size(got) > MaxConnEntryBytes {
		t.Errorf("the last header is %v, the entry takes %d bytes", last, size(got))
	}
}

// Of a repeated member name in a payload the last one counts, in what is checked as in what is
// stored: nothing of the others is left in either (contracts-envelopes-r5-1).
func TestRepeatedNameCountsLast(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	body := string(payloadWith(sess.SID, sess.Nonce, uuid(1), []map[string]any{record("env.navigator", map[string]any{"a": 1})}))
	for _, r := range [][2]string{
		// The first list has another record with a blob that is not declared, and too many runs.
		{`"signals":[`, `"signals":[{"id":"env.screen","v":9,"ctx":"worker","ok":true,"err":null,"ms":1,"raw":1,"timedOut":true,"rawRuns":[` + strings.Repeat("1,", 200) + `1],"blobRefs":["` + strings.Repeat("ab", 32) + `"]},{"id":"env.intl","v":7,"ctx":"window","ok":true,"err":null,"ms":1,"raw":2}],"signals":[`},
		{`"mode":"full"`, `"mode":"heartbeat","mode":"full"`},
		{`"a":1`, `"a":{"gone":1},"z":2,"a":1`},
		{`"page":{`, `"page":{"origin":"https://first.example","path":"/first"},"page":{"path":"/mid",`},
	} {
		if strings.Count(body, r[0]) != 1 {
			t.Fatalf("the body has %q %d times", r[0], strings.Count(body, r[0]))
		}
		body = strings.Replace(body, r[0], r[1], 1)
	}
	if _, stored, raw := h.collect([]byte(body), nil); stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	m := h.manifest(sess.SID)
	read := func(path string) string {
		f, ok := fileEntry(m, path)
		if !ok {
			t.Fatalf("no %s", path)
		}
		data, err := h.st.Blobs().Get(ctx, f.SHA256)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	lines := read("client/signals.jsonl")
	if strings.Count(lines, "\n") != 1 || !strings.Contains(lines, `"id":"env.navigator"`) || !strings.Contains(lines, `"raw":{"a":1,"z":2}`) {
		t.Errorf("client/signals.jsonl = %s", lines)
	}
	if doc := read("client/payloads/" + uuid(1) + ".json"); strings.Contains(doc, "first") || strings.Contains(doc, "heartbeat") || strings.Contains(doc, "env.screen") || !strings.Contains(doc, `"path":"/"`) {
		t.Errorf("the stored payload = %s", doc)
	}
	st, _, err := h.st.Collected(ctx, sess.SID)
	if err != nil || st.Signals["env.navigator"].Outcome != "ok" || st.Signals["env.navigator"].Version != 1 ||
		st.Signals["env.screen"].Outcome != outcomeAbsent || st.Signals["env.intl"].Outcome != outcomeAbsent {
		t.Errorf("collected %+v, %v", st.Signals, err)
	}
	if segs, _ := h.st.Segments(ctx, sess.SID); len(segs) != 1 || segs[0].Mode != "full" || len(segs[0].Collectors) != 1 {
		t.Errorf("segments %+v", segs)
	}
}

// A full payload names everything its SDK collects, as a result or as a skip. The plans of the
// visit do not ask again for a signal it does not name, for which the SDK has no collector, so a
// visit whose signals are all there gets a heartbeat; found with the real SDK, where each page of
// a visit was planned a delta of collectors that do not exist.
func TestSignalsWithoutACollectorAreNotDue(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	first := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
	var have []string
	for _, id := range first.Collect {
		if id != "media.ice" && id != "audio.decode" && id != "env.screen" {
			have = append(have, id)
		}
	}
	if len(have) != len(first.Collect)-3 {
		t.Fatalf("the plan asks for %v", first.Collect)
	}
	waiting := []map[string]string{{"id": "env.screen", "reason": "user-activation"}}
	_, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), planID: first.PlanID, signals: have, skipped: waiting}), nil)
	if stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	p := h.plan(sess.SID, stored.Nonce, first.PlanID, exampleEnv)
	if p.Mode != "delta" || !slices.Equal(p.Collect, []string{"env.screen"}) {
		t.Errorf("plan while a signal waits for an interaction = %+v", p)
	}
	// A delta says nothing about the signals it does not name: its plan did not ask for them.
	_, stored, _ = h.collect(payload(sess.SID, stored.Nonce, payloadOpts{payloadID: uuid(2), planID: p.PlanID, mode: "delta", signals: []string{"env.screen"}}), nil)
	if p := h.plan(sess.SID, stored.Nonce, p.PlanID, exampleEnv); p.Mode != "heartbeat" {
		t.Errorf("plan when the SDK has delivered all it collects = %+v", p)
	}
	// A page with another consent level asks for what the first one did not cover.
	var req map[string]any
	if err := json.Unmarshal(planRequest(t, sess.SID, stored.Nonce, "", exampleEnv), &req); err != nil {
		t.Fatal(err)
	}
	req["consentLevel"] = "T2"
	body, _ := json.Marshal(req)
	r := h.do(http.MethodPost, "/plan", body, nil)
	var t2 contract.CollectionPlan
	r.decode(t, &t2)
	if t2.Mode != "delta" || len(t2.Collect) == 0 || slices.Contains(t2.Collect, "media.ice") || !slices.Contains(t2.Collect, "behavior.scroll") {
		t.Errorf("plan with T2 consent = %+v", t2)
	}
}

// A bundle's consent level is the highest of its payloads': a later page's heartbeat with less
// does not relabel a bundle that holds records of a higher tier. Found with the real SDK.
func TestConsentLevelIsTheHighest(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	nonce := sess.Nonce
	for i, step := range []struct{ level, want string }{
		{"", "T1"}, {"T2", "T2"}, {"T3", "T3"}, {"T1", "T3"}, {"", "T3"},
	} {
		var p map[string]any
		if err := json.Unmarshal(payload(sess.SID, nonce, payloadOpts{payloadID: uuid(i + 1), mode: "delta", signals: []string{"env.navigator"}}), &p); err != nil {
			t.Fatal(err)
		}
		delete(p, "consentLevel")
		if step.level != "" {
			p["consentLevel"] = step.level
		}
		body, _ := json.Marshal(p)
		status, stored, raw := h.collect(body, nil)
		if status != http.StatusOK {
			t.Fatalf("payload %d = %s", i, raw)
		}
		nonce = stored.Nonce
		if m := h.manifest(sess.SID); m.ConsentLevel != step.want {
			t.Errorf("after a payload of %q the bundle's consent level is %s, want %s", step.level, m.ConsentLevel, step.want)
		}
	}
}
