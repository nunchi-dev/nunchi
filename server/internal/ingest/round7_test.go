package ingest

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Findings of review round 7.

func gzipped(t *testing.T, parts ...string) []byte {
	t.Helper()
	var b bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&b, gzip.BestSpeed)
	for _, p := range parts {
		if _, err := io.WriteString(zw, p); err != nil {
			t.Fatal(err)
		}
	}
	zw.Close()
	return b.Bytes()
}

// over gives the harness a store over another backend, with the same configuration.
func (h *harness) over(backend store.Backend) {
	h.t.Helper()
	h.st = store.New(backend, h.st.Blobs(), store.Options{Now: func() time.Time { return h.now }})
	svc, err := New(h.svc.cfg, h.st)
	if err != nil {
		h.t.Fatal(err)
	}
	h.svc, h.mux = svc, http.NewServeMux()
	svc.Register(h.mux)
}

// A network pays for the decompressed bytes that it makes the server read, refused ones too, and
// takes nothing from the others (server-ingest-api-r7-2, contracts-api-r7-1).
func TestInflatedBytesOfANetworkAreBounded(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, func(c *Config) {
		c.Rates = DefaultRates()
		c.Rates.InflatedPerPrefix = 2 * mib
	})
	h.openConn(0x0a0a)
	sess := h.session()
	post := func(addr string, body []byte) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/collect", bytes.NewReader(body))
		req.RemoteAddr = addr
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		return rec
	}
	used := func(prefix string) int64 {
		n, err := h.st.Used(ctx, "inflated-prefix", prefix, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	const attacker, visitor = "203.0.113.7:4000", "198.51.100.9:4000"
	filler := strings.Repeat("<", mib)
	for i, tc := range []struct {
		head   string
		mib    int
		status int
	}{
		{`{"sid":"` + sess.SID + `","nonce":"n_0123456789abcdef0123456789abcdef","a":"`, 1, http.StatusForbidden},
		{`{"sid":"` + sess.SID + `","nonce":"` + sess.Nonce + `","a":"`, 0, http.StatusBadRequest},
		{`{"a":"`, 16, http.StatusTooManyRequests}, // read up to the budget alone
		{`{"a":"`, 16, http.StatusTooManyRequests},
	} {
		before := used("203.0.113.0/24")
		parts := []string{tc.head}
		for range tc.mib {
			parts = append(parts, filler)
		}
		body := gzipped(t, append(parts, `"}`)...)
		rec := post(attacker, body)
		if rec.Code != tc.status {
			t.Errorf("body %d = %d %s", i, rec.Code, rec.Body)
		}
		cost := used("203.0.113.0/24") - before
		switch {
		case tc.status == http.StatusTooManyRequests && (rec.Header().Get("Retry-After") != "60" || cost > mib+mib/2),
			tc.status != http.StatusTooManyRequests && (cost < int64(tc.mib)*mib || cost > int64(tc.mib)*mib+1024):
			t.Errorf("body %d cost %d bytes, Retry-After %q", i, cost, rec.Header().Get("Retry-After"))
		}
	}
	// The network's own payloads wait for the next minute, and another's do not. A body past the
	// limit of one counts as well.
	valid := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
	if rec := post(attacker, valid); rec.Code != http.StatusTooManyRequests {
		t.Errorf("a payload from the same network = %d %s", rec.Code, rec.Body)
	}
	if rec := post(visitor, valid); rec.Code != http.StatusOK {
		t.Errorf("a payload from another network = %d %s", rec.Code, rec.Body)
	}
	if n := used("198.51.100.0/24"); n != int64(len(valid)) {
		t.Errorf("the payload of %d bytes cost %d", len(valid), n)
	}
	h.now = h.now.Add(time.Minute)
	if rec := post(attacker, valid); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "duplicate") {
		t.Errorf("a minute later = %d %s", rec.Code, rec.Body)
	}
	h.svc.cfg.Limits.MaxBody = mib
	if rec := post(attacker, gzipped(t, filler, filler)); rec.Code != http.StatusRequestEntityTooLarge || used("203.0.113.0/24") < mib {
		t.Errorf("a body over the limit = %d %s, cost %d", rec.Code, rec.Body, used("203.0.113.0/24"))
	}
	if r := DefaultRates(); r.InflatedPerPrefix != 512*mib || r.ValuesPerPrefix != 4_000_000 {
		t.Errorf("the defaults are %d bytes and %d values", r.InflatedPerPrefix, r.ValuesPerPrefix)
	}
}

// A number counts as the double it means, wherever a document is validated: the schema library
// takes 12 ms for a 1e-999999 and panics for a 1e1000001 (server-ingest-api-r7-1).
func TestNumbersAreValidatedAsDoubles(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.Rates = Rates{Window: time.Minute, InflatedPerPrefix: 1 << 40} })
	h.openConn(0x0a0a)
	sess := h.session()
	quick := func(what string, f func()) {
		t.Helper()
		start := time.Now()
		if f(); time.Since(start) > 5*time.Second {
			t.Errorf("%s took %v", what, time.Since(start))
		}
	}
	valid := string(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}}))
	record := valid[strings.Index(valid, `{"ctx"`) : strings.Index(valid, `}]`)+1]
	if i := strings.Index(valid, `"signals":[`); record == "" || !json.Valid([]byte(record)) || i < 0 {
		t.Fatalf("no record in %s", valid)
	}
	with := func(old, new string) string {
		t.Helper()
		if strings.Count(record, old) != 1 {
			t.Fatalf("%q is not in %s", old, record)
		}
		return strings.Replace(valid, record, strings.Replace(record, old, new, 1), 1)
	}
	// The review's body: 512 records, about 545 bytes of gzip.
	bad := strings.NewReplacer(`"v":2`, `"v":1e-999999`, `"v":1,`, `"v":1e-999999,`, `"ms":0.8`, `"ms":1e-999999,"runs":1e-999999`).Replace(record)
	many := gzipped(t, strings.Replace(valid, record, bad+strings.Repeat(","+bad, 511), 1))
	quick("512 records", func() {
		if status, _, raw := h.collect(many, nil); status != http.StatusBadRequest || !strings.Contains(string(raw), "invalid-payload") {
			t.Errorf("512 records of %d bytes = %d %.200s", len(many), status, raw)
		}
	})
	for _, number := range []string{"1e400", "-1e309", "1e1000001", "1e99999999999999999999"} {
		quick(number, func() {
			if status, _, raw := h.collect([]byte(with(`"ms":0.8`, `"ms":`+number)), nil); status != http.StatusBadRequest {
				t.Errorf("%s = %d %s", number, status, raw)
			}
		})
	}
	for i, number := range []string{"1e-1000001", "-0", "1e-99999999999999999999", "1.0e2"} {
		quick(number, func() {
			body := strings.Replace(with(`"ms":0.8`, `"ms":`+number), uuid(1), uuid(i+1), 1)
			body = strings.Replace(body, sess.Nonce, h.nonce(sess.SID), 1)
			if status, _, raw := h.collect([]byte(body), nil); status != http.StatusOK {
				t.Errorf("%s = %d %s", number, status, raw)
			}
		})
	}
	// What is stored is the double.
	m := h.manifest(sess.SID)
	f, _ := fileEntry(m, "client/signals.jsonl")
	if lines, _ := h.st.Blobs().Get(context.Background(), f.SHA256); strings.Count(string(lines), `"ms":0,`) != 3 || strings.Count(string(lines), `"ms":100,`) != 1 {
		t.Errorf("stored %s", lines)
	}
	// The plan request, which no nonce guards.
	request := string(planRequest(t, sess.SID, h.nonce(sess.SID), "", exampleEnv))
	for number, status := range map[string]int{"1e-999999": 400, "1e400": 400, "1e1000001": 400, "1e-1000001": 400} {
		body := strings.Replace(request, "[1280,800,24]", "["+number+strings.Repeat(","+number, 5000)+"]", 1)
		if len(body) < 5000 || len(body) > 64<<10 && number != "1e-999999" {
			body = strings.Replace(request, "[1280,800,24]", "["+number+",800,24]", 1)
		}
		quick("a plan with "+number, func() {
			if r := h.do(http.MethodPost, "/plan", gzipped(t, body), nil); r.status != status && r.status != http.StatusRequestEntityTooLarge {
				t.Errorf("a plan with %s = %d %s", number, r.status, r.body)
			}
		})
	}
	if err := roundNumbers([]any{json.Number("12345678901234567890"), map[string]any{"a": json.Number("1e2")}}); err != nil {
		t.Error(err)
	}
}

// A plan lists what the registry marks implemented, whatever the pages of the visit delivered
// (contracts-api-r7-2).
func TestPlansListWhatIsImplemented(t *testing.T) {
	status := map[string]string{}
	for _, m := range contract.Signals {
		status[m.ID] = m.Status
	}
	for _, ice := range []bool{false, true} {
		h := newHarness(t, func(c *Config) { c.ICEServers = ice })
		h.openConn(0x0a0a)
		sess := h.session()
		var req map[string]any
		json.Unmarshal(planRequest(t, sess.SID, sess.Nonce, "", exampleEnv), &req)
		req["consentLevel"] = "T4"
		body, _ := json.Marshal(req)
		var all contract.CollectionPlan
		h.do(http.MethodPost, "/plan", body, nil).decode(t, &all)
		for _, id := range all.Collect {
			if status[id] != "implemented" && status[id] != "research" && id != "media.ice" { // T4
				t.Errorf("the plan asks for %s, which is %s", id, status[id])
			}
		}
		if got := slices.Contains(all.Collect, "media.ice"); got != ice || len(all.Collect) < 50 {
			t.Errorf("ICE servers %v: media.ice %v, %d signals", ice, got, len(all.Collect))
		}

		// A page that runs with a collector list of its own leaves the rest to the next page.
		p := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
		for _, id := range p.Collect {
			if status[id] == "research" {
				t.Errorf("a T1 plan asks for %s, which is %s", id, status[id])
			}
		}
		if !slices.Contains(all.Collect, "ext.dom-traces") || !slices.Contains(all.Collect, "audio.decode") {
			t.Errorf("the T4 plan leaves out research signals: %v", all.Collect)
		}
		_, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), planID: p.PlanID, signals: []string{"env.navigator", "env.screen"}}), nil)
		if stored.Status != "stored" {
			t.Fatalf("payload = %s", raw)
		}
		next := h.plan(sess.SID, stored.Nonce, p.PlanID, exampleEnv)
		if next.Mode != "delta" || len(next.Collect) != len(p.Collect)-2 || slices.Contains(next.Collect, "env.screen") || !slices.Contains(next.Collect, "render.canvas2d") {
			t.Errorf("the next page's plan = %+v", next)
		}
		_, stored, _ = h.collect(payload(sess.SID, stored.Nonce, payloadOpts{payloadID: uuid(2), mode: "delta", planID: next.PlanID, signals: next.Collect}), nil)
		if p := h.plan(sess.SID, stored.Nonce, next.PlanID, exampleEnv); p.Mode != "heartbeat" {
			t.Errorf("the plan when everything is there = %+v", p)
		}
	}
}

// hookedBackend calls a function when a key with the given end is set.
type hookedBackend struct {
	store.Backend
	end  string
	hook func()
	// lists are the visitors' lists of sessions that were written.
	lists map[string]bool
}

func (b *hookedBackend) AddMembers(ctx context.Context, key string, ttl time.Duration, members ...string) error {
	if strings.HasPrefix(key, "visitor:") {
		b.lists[key] = true
	}
	return b.Backend.AddMembers(ctx, key, ttl, members...)
}

func (b *hookedBackend) Set(ctx context.Context, key string, value []byte, ttl time.Duration) error {
	if hook := b.hook; hook != nil && strings.HasSuffix(key, b.end) {
		b.hook = nil
		hook()
	}
	return b.Backend.Set(ctx, key, value, ttl)
}

// An opt-out, or a deletion, that comes while an opt-in is sealed leaves no visitor cookie behind
// (server-ingest-api-r7-3, contracts-api-r7-3).
func TestOptOutDuringASeal(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		method, path, body string
		returning          bool
	}{
		{http.MethodPut, "/v1/report/contribution", `{"contribute":false}`, false},
		{http.MethodPut, "/v1/report/contribution", `{"contribute":false}`, true},
		{http.MethodDelete, "/v1/report", "", false},
		{http.MethodDelete, "/v1/report", "", true},
	} {
		h := demoHarness(t)
		hooked := &hookedBackend{Backend: store.NewMemoryBackend(func() time.Time { return h.now }), end: ":contributes", lists: map[string]bool{}}
		h.over(hooked)
		vid := ""
		if tc.returning {
			vid = optIn(h, h.visitBrowser(2), "")
			h.now = h.now.Add(2 * time.Hour)
		}
		sid := h.visitBrowser(1)
		var out *httptest.ResponseRecorder
		done := make(chan struct{})
		hooked.hook = func() { // the opt-in is past its check, under the session lock
			go func() {
				out = h.demoCallVisitor(tc.method, tc.path, sid, vid, tc.body)
				close(done)
			}()
			for overlaps := false; !overlaps; time.Sleep(time.Millisecond) {
				h.svc.choices.mu.Lock()
				overlaps = h.svc.choices.outs[sid] > 0
				h.svc.choices.mu.Unlock()
			}
		}
		in := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", sid, vid, `{"contribute":true}`)
		<-done
		what := fmt.Sprintf("%s, visitor cookie %v", tc.method, tc.returning)
		if n := len(in.Result().Cookies()); n > 0 || in.Code == http.StatusOK && !strings.Contains(in.Body.String(), `"contributing":false`) ||
			in.Code != http.StatusOK && (in.Code != http.StatusNotFound || tc.method == http.MethodPut) {
			t.Errorf("%s: the opt-in = %d %s, %d cookies", what, in.Code, in.Body, n)
		}
		if out.Code != http.StatusOK || !slices.ContainsFunc(out.Result().Cookies(), func(c *http.Cookie) bool { return c.Name == FirstPartyCookie && c.MaxAge < 0 }) {
			t.Errorf("%s: answered %d %s %v", what, out.Code, out.Body, out.Result().Cookies())
		}
		if is, _ := h.st.Contribution(ctx, sid); is {
			t.Errorf("%s: the session is contributed", what)
		}
		_, kept, _ := h.st.RetainUntil(ctx, sid)
		if kept != (tc.method == http.MethodPut) {
			t.Errorf("%s: kept %v", what, kept)
		}
		for key := range hooked.lists {
			if left, _ := hooked.Members(ctx, key); len(left) > 0 {
				t.Errorf("%s: the visitor's list has %v", what, left)
			}
		}
		if len(hooked.lists) != 1 {
			t.Errorf("%s: %d lists", what, len(hooked.lists))
		}
	}
}

// failingBackend fails the deletions of keys that hold a name.
type failingBackend struct {
	store.Backend
	name string
}

func (b *failingBackend) Del(ctx context.Context, keys ...string) error {
	if b.name != "" && slices.ContainsFunc(keys, func(k string) bool { return strings.Contains(k, b.name) }) {
		return errors.New("test: the backend failed")
	}
	return b.Backend.Del(ctx, keys...)
}

// A deletion that fails at any session still reaches the sessions that the current one replaced
// (server-store-bundle-r6-1, the rest).
func TestDeletionReachesReplacedSessions(t *testing.T) {
	ctx := context.Background()
	for _, again := range []string{"DELETE", "POST /session and DELETE", "the sweep and DELETE"} {
		for at := range 3 {
			h := demoHarness(t)
			h.svc.cfg.Limits.MaxSessionSegments = 1
			failing := &failingBackend{Backend: store.NewMemoryBackend(func() time.Time { return h.now })}
			h.over(failing)
			sids := []string{h.visitBrowser(1)}
			for range 2 {
				last := sids[len(sids)-1]
				var next SessionResponse
				r := h.do(http.MethodPost, "/session", nil, h.cookie(last))
				r.decode(t, &next)
				if next.SID == last {
					t.Fatal("the session is not full")
				}
				h.tokens[next.SID] = (&http.Response{Header: r.header}).Cookies()[0].Value
				_, stored, raw := h.collect(payload(next.SID, next.Nonce, payloadOpts{payloadID: uuid(len(sids) + 10), signals: []string{"env.navigator"}}), nil)
				if stored.Status != "stored" {
					t.Fatalf("payload = %s", raw)
				}
				sids = append(sids, next.SID)
			}
			current := sids[2]
			failing.name = sids[at]
			if rec := h.demoCall(http.MethodDelete, "/v1/report", current, ""); rec.Code != http.StatusInternalServerError {
				t.Fatalf("DELETE while %d fails = %d", at, rec.Code)
			}
			failing.name = ""
			holder := current
			switch again {
			case "POST /session and DELETE":
				r := h.do(http.MethodPost, "/session", nil, h.cookie(current))
				var next SessionResponse
				r.decode(t, &next)
				h.tokens[next.SID] = (&http.Response{Header: r.header}).Cookies()[0].Value
				holder = next.SID
			case "the sweep and DELETE":
				h.now = h.now.Add(time.Minute)
				if _, err := h.svc.SweepRetention(ctx); err != nil {
					t.Fatal(err)
				}
			}
			if rec := h.demoCall(http.MethodDelete, "/v1/report", holder, ""); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"stored":false`) {
				t.Errorf("%s = %d %s", again, rec.Code, rec.Body)
			}
			for i, sid := range sids {
				_, kept, _ := h.st.RetainUntil(ctx, sid)
				segs, _ := h.st.Segments(ctx, sid)
				if kept || len(segs) > 0 {
					t.Errorf("%s after session %d failed: session %d is kept (%v), with %d segments", again, at, i, kept, len(segs))
				}
			}
		}
	}
}
