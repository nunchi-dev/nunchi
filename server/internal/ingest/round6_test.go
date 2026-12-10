package ingest

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/iotest"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Findings of review round 6.

// faultyBackend fails every deletion of keys while it is broken.
type faultyBackend struct {
	store.Backend
	broken atomic.Bool
}

func (b *faultyBackend) Del(ctx context.Context, keys ...string) error {
	if b.broken.Load() {
		return errors.New("test: the backend failed")
	}
	return b.Backend.Del(ctx, keys...)
}

// A deletion that fails half-way leaves the visitor's cookie as what reaches the rest, and nothing
// more is stored for the session (server-store-bundle-r6-1).
func TestHalfDeletedSession(t *testing.T) {
	ctx := context.Background()
	start := func(t *testing.T) (*harness, *faultyBackend, string) {
		h := demoHarness(t)
		faulty := &faultyBackend{Backend: store.NewMemoryBackend(func() time.Time { return h.now })}
		h.st = store.New(faulty, h.st.Blobs(), store.Options{Now: func() time.Time { return h.now }})
		svc, err := New(h.svc.cfg, h.st)
		if err != nil {
			t.Fatal(err)
		}
		h.svc, h.mux = svc, http.NewServeMux()
		svc.Register(h.mux)
		sid := h.visitBrowser(1)
		optIn(h, sid, "")
		faulty.broken.Store(true)
		if rec := h.demoCall(http.MethodDelete, "/v1/report", sid, ""); rec.Code != http.StatusInternalServerError {
			t.Fatalf("DELETE while the backend fails = %d %s", rec.Code, rec.Body)
		}
		return h, faulty, sid
	}
	gone := func(t *testing.T, h *harness, sid string) {
		t.Helper()
		_, kept, _ := h.st.RetainUntil(ctx, sid)
		_, sealed, _ := h.st.BundleOf(ctx, sid)
		segs, _ := h.st.Segments(ctx, sid)
		if left, _ := h.st.Deleting(ctx, sid); kept || sealed || left || len(segs) > 0 {
			t.Errorf("of the session: retention %v, bundle %v, %d segments, mark %v", kept, sealed, len(segs), left)
		}
	}

	t.Run("nothing more is stored", func(t *testing.T) {
		h, faulty, sid := start(t)
		until, _, _ := h.st.RetainUntil(ctx, sid)
		faulty.broken.Store(false)
		sealed, _, _ := h.st.BundleOf(ctx, sid)
		if n, err := h.svc.RebuildBundle(ctx, sid); n != 0 || err != nil {
			t.Errorf("reseal: %d segments, %v", n, err)
		}
		if now, _, _ := h.st.BundleOf(ctx, sid); now != sealed {
			t.Error("a reseal wrote a bundle")
		}
		if now, _, _ := h.st.RetainUntil(ctx, sid); now != until || until.After(h.now) {
			t.Errorf("kept until %v, then %v", until, now)
		}
		if rec := h.demoCall(http.MethodGet, "/v1/report", sid, ""); rec.Code != http.StatusNotFound {
			t.Errorf("GET /v1/report = %d", rec.Code)
		}
		if rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sid, `{"contribute":true}`); rec.Code != http.StatusNotFound {
			t.Errorf("opt-in = %d %s", rec.Code, rec.Body)
		}
		if exists, err := h.svc.sessionExists(ctx, sid); exists || err != nil {
			t.Errorf("the session exists: %v, %v", exists, err)
		}
	})
	t.Run("DELETE again", func(t *testing.T) {
		h, faulty, sid := start(t)
		faulty.broken.Store(false)
		if rec := h.demoCall(http.MethodDelete, "/v1/report", sid, ""); rec.Code != http.StatusOK {
			t.Errorf("DELETE again = %d %s", rec.Code, rec.Body)
		}
		gone(t, h, sid)
	})
	t.Run("the page loads again", func(t *testing.T) {
		h, faulty, sid := start(t)
		r := h.do(http.MethodPost, "/session", nil, h.cookie(sid))
		if r.status != http.StatusInternalServerError || r.header.Get("Set-Cookie") != "" {
			t.Errorf("POST /session while the backend fails = %d %q", r.status, r.header.Get("Set-Cookie"))
		}
		faulty.broken.Store(false)
		var sess SessionResponse
		if r = h.do(http.MethodPost, "/session", nil, h.cookie(sid)); r.status != http.StatusOK {
			t.Fatalf("POST /session = %d %s", r.status, r.body)
		}
		if r.decode(t, &sess); sess.SID == sid || len(sess.Replaced) > 0 {
			t.Errorf("POST /session = %+v", sess)
		}
		gone(t, h, sid)
	})
	t.Run("the next sweep", func(t *testing.T) {
		h, faulty, sid := start(t)
		faulty.broken.Store(false)
		h.now = h.now.Add(time.Minute)
		if n, err := h.svc.SweepRetention(ctx); n != 1 || err != nil {
			t.Errorf("the sweep deleted %d, %v", n, err)
		}
		gone(t, h, sid)
	})
}

// An opt-out that overlaps an opt-in wins, whichever of them takes the session lock first
// (server-ingest-api-r6-1).
func TestOptOutWinsOverAnOptInOnItsWay(t *testing.T) {
	ctx := context.Background()
	for _, returning := range []bool{false, true} { // whether the request holds the visitor cookie
		for i := range 20 {
			h := demoHarness(t)
			h.svc.cfg.Rates.DemoPerSession = 0
			vid := ""
			if returning {
				vid = optIn(h, h.visitBrowser(2), "")
				h.now = h.now.Add(2 * time.Hour) // another visit
			}
			sid := h.visitBrowser(1)
			before, _, _ := h.st.RetainUntil(ctx, sid)
			waiting := func(in, out int) {
				t.Helper()
				for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
					h.svc.choices.mu.Lock()
					ok := len(h.svc.choices.ins) == in && h.svc.choices.outs[sid] == out
					h.svc.choices.mu.Unlock()
					if ok {
						return
					} else if time.Now().After(deadline) {
						t.Fatal("the choice does not arrive")
					}
				}
			}
			unlock := h.svc.lockSession(sid) // a payload is being sealed
			var in, out *httptest.ResponseRecorder
			var wg sync.WaitGroup
			opt := func(rec **httptest.ResponseRecorder, choice bool) func() {
				return func() {
					*rec = h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", sid, vid, fmt.Sprintf(`{"contribute":%v}`, choice))
				}
			}
			if i%2 == 0 {
				wg.Go(opt(&in, true))
				waiting(1, 0)
				wg.Go(opt(&out, false))
			} else {
				wg.Go(opt(&out, false))
				waiting(0, 1)
				wg.Go(opt(&in, true))
			}
			waiting(1, 1)
			unlock()
			wg.Wait()
			if out.Code != http.StatusOK || !strings.Contains(out.Body.String(), `"contributing":false`) {
				t.Errorf("opt-out = %d %s", out.Code, out.Body)
			}
			if in.Code != http.StatusOK || !strings.Contains(in.Body.String(), `"contributing":false`) || len(in.Result().Cookies()) > 0 {
				t.Errorf("opt-in = %d %s %v", in.Code, in.Body, in.Result().Cookies())
			}
			if is, _ := h.st.Contribution(ctx, sid); is {
				t.Fatal("the session is contributed after the opt-out was answered")
			}
			if until, _, _ := h.st.RetainUntil(ctx, sid); until != before {
				t.Errorf("kept until %v, not %v", until, before)
			}
			h.svc.choices.mu.Lock()
			if n := len(h.svc.choices.ins) + len(h.svc.choices.outs); n > 0 {
				t.Errorf("%d choices are still noted", n)
			}
			h.svc.choices.mu.Unlock()
			// A choice made after both is the visitor's.
			optIn(h, sid, vid)
			if is, _ := h.st.Contribution(ctx, sid); !is {
				t.Error("a later opt-in does nothing")
			}
		}
	}
}

// A body is parsed only for a session that has the nonce it names, and only so much at once
// (server-ingest-api-r6-3).
func TestPayloadsAreParsedWithinTheGate(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess, other := h.session(), h.session()
	h.svc.parseWait = 10 * time.Millisecond
	leave := h.svc.parsing.enter(context.Background(), h.svc.cfg.Limits.MaxBody*parsedAtOnce, time.Second)
	if leave == nil {
		t.Fatal("the gate is not open")
	}
	post := func(body []byte) reply { return h.do(http.MethodPost, "/collect", body, nil) }
	valid := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
	if r := post(valid); r.status != http.StatusServiceUnavailable || r.header.Get("Retry-After") != "2" || !strings.Contains(string(r.body), `"busy"`) {
		t.Errorf("while other payloads are parsed = %d %s, Retry-After %q", r.status, r.body, r.header.Get("Retry-After"))
	}
	for _, tc := range []struct {
		name, body string
		status     int
		code       string
	}{
		{"an unknown nonce", string(payload(sess.SID, "n_0123456789abcdef0123456789abcdef", payloadOpts{payloadID: uuid(1)})), 403, "unknown-nonce"},
		{"another session's nonce", string(payload(sess.SID, other.Nonce, payloadOpts{payloadID: uuid(1)})), 409, "nonce-reused"},
		{"no nonce", `{"sid":"` + sess.SID + `","a":[0,0,0]}`, 400, "invalid-payload"},
		{"a nonce inside", `{"sid":"` + sess.SID + `","a":{"nonce":"` + sess.Nonce + `"}}`, 400, "invalid-payload"},
		{"no object", `["sid","nonce"]`, 400, "invalid-payload"},
		{"nothing", ``, 400, "invalid-payload"},
	} {
		if r := post([]byte(tc.body)); r.status != tc.status || !strings.Contains(string(r.body), `"`+tc.code+`"`) {
			t.Errorf("%s = %d %s", tc.name, r.status, r.body)
		}
	}
	leave()
	if r := post(valid); r.status != http.StatusOK {
		t.Errorf("payload = %d %s", r.status, r.body)
	}
	if h.svc.parsing.free != h.svc.parsing.total {
		t.Errorf("%d of %d bytes are still taken", h.svc.parsing.total-h.svc.parsing.free, h.svc.parsing.total)
	}
	// A repeated send stays a duplicate, whatever nonce it names now.
	again := payload(sess.SID, "n_0123456789abcdef0123456789abcdef", payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
	if status, resp, raw := h.collect(again, nil); resp.Status != "duplicate" || resp.Nonce != "" {
		t.Errorf("a stored payload again = %d %s", status, raw)
	}
	// Bodies that cannot be read, and one that decompresses past the limit.
	h.svc.cfg.Limits.MaxBody = 64 << 10
	var bomb bytes.Buffer
	zw := gzip.NewWriter(&bomb)
	io.WriteString(zw, `{"sid":"`+sess.SID+`","nonce":"`+sess.Nonce+`","a":"`)
	zw.Write(bytes.Repeat([]byte("<"), 64<<10))
	zw.Close()
	for _, tc := range []struct {
		body   []byte
		status int
	}{{bomb.Bytes(), 413}, {bomb.Bytes()[:40], 400}, {[]byte{0x1f, 0x8b, 0}, 400}, {bytes.Repeat([]byte(" "), 64<<10+1), 413}} {
		if r := post(tc.body); r.status != tc.status {
			t.Errorf("%d bytes = %d %s", len(tc.body), r.status, r.body)
		}
	}
}

func TestPeekPayload(t *testing.T) {
	long := strings.Repeat("x", 2000)
	for _, tc := range []struct{ body, sid, nonce string }{
		{`{"sid":"a","nonce":"b","payloadId":"c"}`, "a", "b"},
		{" {\n\t\"nonce\" : \"b\" ,\r\n \"sid\" : \"a\" } ", "a", "b"},
		{`{"sid":"first","x":{"sid":"in","nonce":"in"},"y":["sid","nonce",{"sid":"in"}],"sid":"last","nonce":"b"}`, "last", "b"},
		{`{"sid":"a\"}","nonce":"b\\"}`, `a"}`, `b\`},
		{`{"a":"\"sid\":\"no\"","b":"}","sid":"a","nonce":"b"}`, "a", "b"},
		{`{"sid":"a","sid":1,"nonce":"b","nonce":{}}`, "", ""},
		{`{"sid":"a","sid":null,"nonce":"b","nonce":["b"]}`, "", ""},
		{`{"sid":1,"sid":"a","nonce":[],"nonce":"b"}`, "a", "b"},
		{`{"sid":"` + long + `","nonce":"b"}`, "", "b"},
		{`{"` + long + `":"z","sid":"a","nonce":"b"}`, "a", "b"},
		{`"sid"`, "", ""}, {`[{"sid":"a","nonce":"b"}]`, "", ""}, {`}}{"sid":"a"`, "", ""}, {``, "", ""}, {`{"sid`, "", ""},
	} {
		for _, r := range []io.Reader{strings.NewReader(tc.body), iotest.OneByteReader(strings.NewReader(tc.body)), iotest.DataErrReader(strings.NewReader(tc.body))} {
			peek, err := peekPayload(r)
			if err != nil || peek.sid != tc.sid || peek.nonce != tc.nonce || peek.size != int64(len(tc.body)) {
				t.Errorf("%.60q: %+v, %v", tc.body, peek, err)
			}
		}
	}
	// It reads what the decoder reads of any JSON object.
	gen := rand.New(rand.NewPCG(6, 3))
	var value func(depth int) any
	value = func(depth int) any {
		switch n := gen.IntN(7); {
		case n < 3:
			return []string{"a", `"sid":"x"`, `\`, `\"`, "nonce", "sid", "é \x01", "{[", "]}", ","}[gen.IntN(10)]
		case n == 3:
			return gen.IntN(1000)
		case n == 4 || depth == 0:
			return nil
		case n == 5:
			return []any{value(depth - 1), value(depth - 1)}
		}
		m := map[string]any{}
		for range gen.IntN(4) {
			m[[]string{"sid", "nonce", "payloadId", "a\"", `b\`, ""}[gen.IntN(6)]] = value(depth - 1)
		}
		return m
	}
	for range 3000 {
		m := map[string]any{}
		for range gen.IntN(6) {
			m[[]string{"sid", "nonce", "payloadId", "a\"", `b\`, ""}[gen.IntN(6)]] = value(3)
		}
		text, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		if gen.IntN(2) == 0 {
			var b bytes.Buffer
			json.Indent(&b, text, " ", "\t")
			text = b.Bytes()
		}
		str := func(name string) string { s, _ := m[name].(string); return s }
		if peek, err := peekPayload(bytes.NewReader(text)); err != nil || peek.sid != str("sid") || peek.nonce != str("nonce") || peek.payloadID != str("payloadId") {
			t.Fatalf("%s: %+v, %v", text, peek, err)
		}
	}
}

func TestGate(t *testing.T) {
	ctx := context.Background()
	g := newGate(10)
	a, b := g.enter(ctx, 6, 0), g.enter(ctx, 4, 0)
	if a == nil || b == nil || g.enter(ctx, 1, time.Millisecond) != nil {
		t.Fatal("the gate does not hold its weight")
	}
	// The one that waits longest goes first, however little those behind it weigh.
	order := make(chan string, 2)
	wait := func(name string, weight int64, n int) {
		go func() {
			leave := g.enter(ctx, weight, 5*time.Second)
			order <- name
			leave()
		}()
		for {
			g.mu.Lock()
			queued := len(g.queue)
			g.mu.Unlock()
			if queued == n {
				return
			}
			time.Sleep(time.Millisecond)
		}
	}
	wait("heavy", 99, 1) // all of it
	wait("light", 1, 2)
	b()
	if g.enter(ctx, 1, time.Millisecond) != nil {
		t.Error("one passed before those that wait")
	}
	select {
	case name := <-order:
		t.Errorf("%s passed while the gate was taken", name)
	case <-time.After(20 * time.Millisecond):
	}
	a()
	a() // twice gives nothing more back
	if first, second := <-order, <-order; first != "heavy" || second != "light" {
		t.Errorf("%s passed before %s", first, second)
	}
	// One that gives up lets those behind it in.
	a = g.enter(ctx, 9, 0)
	gone, cancel := context.WithCancel(ctx)
	refused := make(chan bool)
	go func() { refused <- g.enter(gone, 5, time.Minute) == nil }()
	for queued := 0; queued == 0; time.Sleep(time.Millisecond) {
		g.mu.Lock()
		queued = len(g.queue)
		g.mu.Unlock()
	}
	go func() {
		leave := g.enter(ctx, 1, 5*time.Second)
		order <- "behind"
		leave()
	}()
	cancel()
	if !<-refused || <-order != "behind" {
		t.Error("the one behind did not pass")
	}
	a()
	// Never more than the whole, and everything comes back.
	var held, most atomic.Int64
	var wg sync.WaitGroup
	for i := range 200 {
		wg.Go(func() {
			weight := int64(i%7) + 1
			leave := g.enter(ctx, weight, time.Duration(i%3)*time.Millisecond)
			if leave == nil {
				return
			}
			now := held.Add(weight)
			for old := most.Load(); now > old && !most.CompareAndSwap(old, now); old = most.Load() {
			}
			time.Sleep(time.Millisecond)
			held.Add(-weight)
			leave()
		})
	}
	wg.Wait()
	if most.Load() > 10 {
		t.Errorf("%d passed at once", most.Load())
	}
	if leave := g.enter(ctx, 10, time.Second); leave == nil || len(g.queue) > 0 {
		t.Errorf("free %d, waiting %d", g.free, len(g.queue))
	}
}

// A skip of the page decides over the record of a worker that failed
// (server-ingest-api-r6-2).
func TestFinalSkipOfTheWindowDecides(t *testing.T) {
	for _, tc := range []struct {
		reason, ctx string
		window      bool // whether the page delivered a record too
		due         bool
	}{
		{"unsupported", "", false, false}, {"unsupported", "window", false, false}, {"secure-context", "", false, false},
		{"unsupported", "worker", false, true}, {"permission", "", false, true}, {"unsupported", "", true, true},
	} {
		h := newHarness(t, nil)
		h.openConn(0x0a0a)
		sess := h.session()
		first := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
		failed := record("env.network-info", nil)
		failed["ctx"], failed["ok"], failed["err"] = "worker", false, map[string]any{"name": "TimeoutError", "message": "worker"}
		records := []map[string]any{failed}
		if tc.window {
			r := record("env.network-info", nil)
			r["ok"], r["err"] = false, map[string]any{"name": "Error", "message": "boom"}
			records = append(records, r)
		}
		var body map[string]any
		json.Unmarshal(payloadWith(sess.SID, sess.Nonce, uuid(1), records), &body)
		skip := map[string]any{"id": "env.network-info", "reason": tc.reason}
		if tc.ctx != "" {
			skip["ctx"] = tc.ctx
		}
		body["skipped"], body["planId"] = []any{skip}, first.PlanID
		text, _ := json.Marshal(body)
		_, stored, raw := h.collect(text, nil)
		if stored.Status != "stored" {
			t.Fatalf("payload = %s", raw)
		}
		next := h.plan(sess.SID, stored.Nonce, first.PlanID, exampleEnv)
		if got := slices.Contains(next.Collect, "env.network-info"); got != tc.due {
			t.Errorf("%+v: due %v, %s %v", tc, got, next.Mode, next.Collect)
		}
	}
}

// A session without a full payload has no fingerprint, and one without room passes its payload on
// to a new session: their plans are full (contracts-api-r6-1).
func TestPlansAreFullUntilAFullPayload(t *testing.T) {
	isFull := func(t *testing.T, what string, p contract.CollectionPlan, all []string) {
		t.Helper()
		if p.Mode != "full" || p.Reason != "new-browser" || !slices.Equal(p.Collect, all) {
			t.Errorf("%s: plan %s/%s of %d signals", what, p.Mode, p.Reason, len(p.Collect))
		}
	}
	t.Run("after a moved heartbeat or delta", func(t *testing.T) {
		h := newHarness(t, nil)
		h.openConn(0x0a0a)
		sess := h.session()
		all := h.plan(sess.SID, sess.Nonce, "", exampleEnv).Collect
		nonce := sess.Nonce
		for i, o := range []payloadOpts{{mode: "heartbeat", planID: "p_of_another_session"}, {mode: "delta", signals: []string{"behavior.scroll"}}} {
			o.payloadID = uuid(i + 1)
			_, stored, raw := h.collect(payload(sess.SID, nonce, o), nil)
			if stored.Status != "stored" {
				t.Fatalf("%s payload = %s", o.mode, raw)
			}
			nonce = stored.Nonce
			isFull(t, "after a "+o.mode, h.plan(sess.SID, nonce, "", exampleEnv), all)
		}
		p := h.plan(sess.SID, nonce, "", exampleEnv)
		_, stored, _ := h.collect(payload(sess.SID, nonce, payloadOpts{payloadID: uuid(9), planID: p.PlanID, signals: all}), nil)
		if p := h.plan(sess.SID, stored.Nonce, "", exampleEnv); p.Mode != "heartbeat" {
			t.Errorf("after the full payload: %+v", p)
		}
	})
	t.Run("without room", func(t *testing.T) {
		h := newHarness(t, func(c *Config) {
			c.Limits = DefaultLimits()
			c.Limits.MaxSessionSegments = 2
		})
		h.openConn(0x0a0a)
		sess := h.session()
		p := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
		_, stored, _ := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), planID: p.PlanID, signals: p.Collect}), nil)
		if p := h.plan(sess.SID, stored.Nonce, "", exampleEnv); p.Mode != "heartbeat" {
			t.Errorf("with room: %+v", p)
		}
		_, stored, _ = h.collect(payload(sess.SID, stored.Nonce, payloadOpts{payloadID: uuid(2), mode: "heartbeat"}), nil)
		isFull(t, "a full session", h.plan(sess.SID, stored.Nonce, "", exampleEnv), p.Collect)
	})
	t.Run("after the visit", func(t *testing.T) {
		h := demoHarness(t)
		sess := h.session()
		p := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
		_, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), planID: p.PlanID, signals: p.Collect}), nil)
		if stored.Status != "stored" {
			t.Fatalf("payload = %s", raw)
		}
		optIn(h, sess.SID, "")
		h.now = h.now.Add(61 * time.Minute)
		isFull(t, "a contributed session", h.plan(sess.SID, stored.Nonce, "", exampleEnv), p.Collect)
	})
}

// What a payload's own plan asked for and the payload does not name has no collector in its SDK,
// whatever the mode of the plan (contracts-api-r6-2, server-ingest-api-r6-4).
func TestAnyPlanTellsWhatHasNoCollector(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.Rates = Rates{} })
	h.openConn(0x0a0a)
	sess := h.session()
	tier := func(nonce, level string) contract.CollectionPlan {
		t.Helper()
		var req map[string]any
		json.Unmarshal(planRequest(t, sess.SID, nonce, "", exampleEnv), &req)
		req["consentLevel"] = level
		body, _ := json.Marshal(req)
		var p contract.CollectionPlan
		h.do(http.MethodPost, "/plan", body, nil).decode(t, &p)
		return p
	}
	without := func(list []string, missing ...string) []string {
		return slices.DeleteFunc(slices.Clone(list), func(id string) bool { return slices.Contains(missing, id) })
	}
	n := 0
	send := func(nonce string, o payloadOpts) string {
		t.Helper()
		n++
		o.payloadID = uuid(n)
		_, stored, raw := h.collect(payload(sess.SID, nonce, o), nil)
		if stored.Status != "stored" {
			t.Fatalf("payload = %s", raw)
		}
		return stored.Nonce
	}
	waiting := []map[string]string{{"id": "css.supports", "reason": "user-activation"}}
	p := tier(sess.Nonce, "T1")
	nonce := send(sess.Nonce, payloadOpts{planID: p.PlanID, signals: without(p.Collect, "media.ice", "css.supports"), skipped: waiting})
	// The visitor consents to T3: the plan asks for what T3 adds, and its delta names two of them.
	p = tier(nonce, "T3")
	if p.Mode != "delta" || slices.Contains(p.Collect, "media.ice") || !slices.Contains(p.Collect, "audio.mic-track") {
		t.Fatalf("plan with T3 consent = %+v", p)
	}
	missing := []string{"audio.mic-track", "storage.push-endpoint"}
	plan := p
	nonce = send(nonce, payloadOpts{mode: "delta", planID: plan.PlanID, signals: without(plan.Collect, append(missing, "css.supports")...), skipped: waiting})
	if p = tier(nonce, "T3"); p.Mode != "delta" || !slices.Equal(p.Collect, []string{"css.supports"}) {
		t.Fatalf("plan after the delta = %+v", p)
	}
	// The interaction's payload names the same plan, with a nonce of its own, and says nothing
	// about the rest of it.
	nonce = send(nonce, payloadOpts{mode: "delta", planID: plan.PlanID, signals: []string{"env.navigator"}})
	if p = tier(nonce, "T3"); p.Mode != "delta" || !slices.Equal(p.Collect, []string{"css.supports"}) {
		t.Errorf("plan after the interaction = %+v", p)
	}
	nonce = send(nonce, payloadOpts{mode: "delta", planID: p.PlanID, signals: []string{"css.supports"}})
	if p = tier(nonce, "T3"); p.Mode != "heartbeat" {
		t.Errorf("plan when everything is there = %+v", p)
	}
	// What was kept of the plans goes with the session.
	if err := h.svc.DeleteSession(context.Background(), sess.SID); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := h.st.NoncePlan(context.Background(), nonce); ok || err != nil {
		t.Errorf("a plan is left: %v", err)
	}
}
