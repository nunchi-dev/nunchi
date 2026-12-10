package ingest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Findings of review round 8.

// withRaw returns a payload whose one record has the given text as its raw value.
func withRaw(sess SessionResponse, nonce string, n int, id, raw string) []byte {
	records := []map[string]any{record(id, "RAW")}
	return []byte(strings.Replace(string(payloadWith(sess.SID, nonce, uuid(n), records)), `"raw":"RAW"`, `"raw":`+raw, 1))
}

// withMember returns a payload with one member more.
func withMember(body []byte, text string) []byte {
	return []byte(strings.Replace(string(body), `"mode"`, text+`,"mode"`, 1))
}

func valuesOf(t *testing.T, body []byte) int64 {
	t.Helper()
	peek, err := peekPayload(bytes.NewReader(body), 1<<40, func(size, values int64) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	return peek.values
}

func refuse(t *testing.T, r reply, status int, code string) {
	t.Helper()
	if r.status != status || !strings.Contains(string(r.body), `"`+code+`"`) || len(r.body) > 1000 {
		t.Errorf("= %d %.300s, want %d %s", r.status, r.body, status, code)
	}
}

// A body holds at most MaxValues JSON values, and a network sends at most ValuesPerPrefix of them
// in a minute, those of refused bodies included (server-ingest-api-r8-2, contracts-api-r8-1, r8-3).
func TestValuesAreBounded(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, func(c *Config) {
		c.Limits = DefaultLimits()
		c.Limits.MaxValues = 2000
		c.Rates = DefaultRates()
		c.Rates.ValuesPerPrefix = 10_000
	})
	if DefaultLimits().MaxValues != 400_000 {
		t.Error("the default is not 400,000")
	}
	h.openConn(0x0a0a)
	sess := h.session()
	post := func(body []byte) reply { return h.do(http.MethodPost, "/collect", body, nil) }
	used := func() int64 {
		n, err := h.st.Used(ctx, "values-prefix", "192.0.2.0/24", time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	list := func(values int64, nonce string, n int) []byte {
		base := withRaw(sess, nonce, n, "env.navigator", `[0,"{[,,\"]}"]`)
		body := withRaw(sess, nonce, n, "env.navigator", `[0,"{[,,\"]}"`+strings.Repeat(",0", int(values-valuesOf(t, base)))+`]`)
		if got := valuesOf(t, body); got != values {
			t.Fatalf("the body holds %d values, not %d", got, values)
		}
		return body
	}
	// Exactly as many as allowed, and one more.
	if r := post(list(2000, sess.Nonce, 1)); r.status != http.StatusOK {
		t.Fatalf("2000 values = %d %s", r.status, r.body)
	}
	if used() != 2000 {
		t.Errorf("2000 values cost %d", used())
	}
	nonce := h.nonce(sess.SID)
	refuse(t, post(list(2001, nonce, 2)), http.StatusRequestEntityTooLarge, "too-large")
	refuse(t, post([]byte("["+strings.Repeat("0,"+strings.Repeat(" ", 30), 100_000)+"0]")), http.StatusRequestEntityTooLarge, "too-large")
	// Not more than the cap and one read counts of a body that holds too many.
	if n := used(); n < 6000 || n > 6001+1024 {
		t.Errorf("after bodies of 2000, 2001 and 100,000 values: %d", n)
	}
	h.now = h.now.Add(time.Minute)
	for i := range 5 { // each costs 2000, whatever becomes of it
		body := list(2000, "n_0123456789abcdef0123456789abcdef", 3)
		refuse(t, post(body), http.StatusForbidden, "unknown-nonce")
		if used() != int64(i+1)*2000 {
			t.Errorf("after %d bodies of 2000 values: %d", i+1, used())
		}
	}
	valid := list(1000, nonce, 4)
	r := post(valid)
	refuse(t, r, http.StatusTooManyRequests, "rate-limited")
	if r.header.Get("Retry-After") != "60" {
		t.Errorf("Retry-After %q", r.header.Get("Retry-After"))
	}
	req := httptest.NewRequest(http.MethodPost, "/collect", bytes.NewReader(valid))
	req.RemoteAddr = "198.51.100.9:4000"
	rec := httptest.NewRecorder()
	if h.mux.ServeHTTP(rec, req); rec.Code != http.StatusOK {
		t.Errorf("a payload from another network = %d %s", rec.Code, rec.Body)
	}
}

// ctxBackend fails the operations of a cancelled context, as a Redis client does.
type ctxBackend struct{ store.Backend }

func (b ctxBackend) IncrBy(ctx context.Context, key string, n int64, ttl time.Duration) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	return b.Backend.IncrBy(ctx, key, n, ttl)
}

// What a request costs is charged although its client left, and no more of it is read
// (server-ingest-api-r8-4).
func TestCancelledRequestsAreCharged(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, func(c *Config) { c.Rates = DefaultRates() })
	h.over(ctxBackend{store.NewMemoryBackend(func() time.Time { return h.now })})
	gone, cancel := context.WithCancel(ctx)
	cancel()
	body := gzipped(t, `{"a":"`, strings.Repeat("<", 8*mib), `"}`)
	for i := range 3 {
		req := httptest.NewRequest(http.MethodPost, "/collect", bytes.NewReader(body)).WithContext(gone)
		req.RemoteAddr = "192.0.2.10:51000"
		h.mux.ServeHTTP(httptest.NewRecorder(), req)
		bytes, _ := h.st.Used(ctx, "inflated-prefix", "192.0.2.0/24", time.Minute)
		payloads, _ := h.st.Used(ctx, "payload-prefix", "192.0.2.0/24", time.Minute)
		if per := bytes / int64(i+1); per < peekStep || per > 2*peekStep || payloads != int64(i+1) {
			t.Errorf("after %d requests: %d bytes, %d payloads", i+1, bytes, payloads)
		}
	}
}

// unread fails the test when it is read.
type unread struct{ t *testing.T }

func (u unread) Read([]byte) (int, error) {
	u.t.Error("the body of a rate-limited request is read")
	return 0, io.EOF
}

// The plan limit answers before anything of the request is read, and a plan request is small
// (contracts-api-r8-2).
func TestPlanLimitComesFirst(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Rates = DefaultRates()
		c.Rates.PlanPerPrefix = 4
	})
	h.openConn(0x0a0a)
	sess := h.session()
	request := string(planRequest(t, sess.SID, sess.Nonce, "", exampleEnv))
	plan := func(body string) reply { return h.do(http.MethodPost, "/plan", gzipped(t, body), nil) }
	refuse(t, plan(strings.Replace(request, `"languages":["en-US","en"]`, `"languages":[`+strings.Repeat("0,", 3000)+`0]`, 1)), http.StatusBadRequest, "invalid-plan-request")
	refuse(t, plan(strings.Replace(request, `"languages":["en-US","en"]`, `"languages":[0,0]`, 1)), http.StatusBadRequest, "invalid-plan-request")
	refuse(t, plan(request+strings.Repeat(" ", 8<<10)), http.StatusRequestEntityTooLarge, "too-large")
	if r := plan(request + strings.Repeat(" ", 8<<10-len(request))); r.status != http.StatusOK || !strings.Contains(string(r.body), `"full"`) {
		t.Errorf("a plan request of 8 KiB = %d %s", r.status, r.body)
	}
	req := httptest.NewRequest(http.MethodPost, "/plan", unread{t})
	req.RemoteAddr = "192.0.2.10:51000"
	rec := httptest.NewRecorder()
	if h.mux.ServeHTTP(rec, req); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "rate-limited") {
		t.Errorf("past the limit = %d %s", rec.Code, rec.Body)
	}
}

// The schema library keeps an error for each element of an array, also of one that is too long. So
// every array that a request's schema bounds is checked before it, and one error is reported.
func TestArraysAreCheckedBeforeTheSchema(t *testing.T) {
	for file, want := range map[string]map[string]float64{
		"collect-payload": {"signals": 512, "skipped": 512, "blobs": 128, "rawRuns": 16, "grantedPermissions": 64, "blobRefs": 32},
		"plan-request":    {"languages": 32, "uaBrands": 16, "screen": 3},
	} {
		data, err := schemaFS.ReadFile("schemas/" + file + ".schema.json")
		if err != nil {
			t.Fatal(err)
		}
		var doc any
		if err := json.Unmarshal(data, &doc); err != nil {
			t.Fatal(err)
		}
		got := map[string]float64{}
		var walk func(name string, v any)
		walk = func(name string, v any) {
			switch v := v.(type) {
			case map[string]any:
				if n, ok := v["maxItems"].(float64); ok {
					got[name] = n
				}
				for k, e := range v {
					walk(k, e)
				}
			case []any:
				for _, e := range v {
					walk(name, e)
				}
			}
		}
		if walk("", doc); !maps.Equal(got, want) {
			t.Errorf("%s bounds the arrays %v; checkLengths, checkPayloadLimits or readPlanRequest check %v", file, got, want)
		}
	}
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	post := func(body []byte) reply { return h.do(http.MethodPost, "/collect", body, nil) }
	valid := withRaw(sess, sess.Nonce, 1, "env.navigator", "{}")
	digests := `"` + strings.Repeat("ab", 32) + `"`
	refs := func(n int) []byte {
		return []byte(strings.Replace(string(valid), `"raw"`, `"blobRefs":[`+strings.Repeat(digests+",", n-1)+digests+`],"raw"`, 1))
	}
	refuse(t, post(refs(33)), http.StatusBadRequest, "invalid-payload")
	refuse(t, post(refs(32)), http.StatusBadRequest, "invalid-blob") // past the schema: undeclared
	grants := func(n int) []byte {
		list := make([]string, n)
		for i := range list {
			list[i] = fmt.Sprintf("%q", fmt.Sprint("permission", i))
		}
		return withMember(valid, `"grantedPermissions":[`+strings.Join(list, ",")+`]`)
	}
	refuse(t, post(grants(65)), http.StatusBadRequest, "invalid-payload")
	if r := post(grants(64)); r.status != http.StatusOK {
		t.Errorf("64 permissions = %d %s", r.status, r.body)
	}
	// One error of many.
	bad := []byte(strings.Replace(string(withRaw(sess, h.nonce(sess.SID), 2, "env.navigator", "{}")), `"signals":[`, `"signals":[`+strings.Repeat(`{"id":1},`, 400), 1))
	r := post(bad)
	refuse(t, r, http.StatusBadRequest, "invalid-payload")
	if strings.Count(string(r.body), "at '/") != 1 {
		t.Errorf("errors: %s", r.body)
	}
}

// allocated returns the bytes that f allocated, in MiB.
func allocated(f func()) uint64 {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	before := m.TotalAlloc
	f()
	runtime.ReadMemStats(&m)
	return (m.TotalAlloc - before) >> 20
}

// The bodies that the reviews sent cost seconds and gigabytes; none costs much now.
func TestHostileBodiesCostLittle(t *testing.T) {
	// The bounds leave room for the race detector, which allocates more.
	h := newHarness(t, func(c *Config) { c.Rates = Rates{Window: time.Minute} })
	h.openConn(0x0a0a)
	sess := h.session()
	valid := func(n int) []byte {
		return withRaw(sess, h.nonce(sess.SID), n, "env.navigator", `{"userAgent":"x"}`)
	}
	const most = 398_000 // values, beside those of the payload itself
	zeros := "[" + strings.Repeat("0,", most) + "0]"
	nested := "[" + strings.Repeat(strings.Repeat(`{"":`, 45)+"0"+strings.Repeat("}", 45)+",", most/46) + "0]"
	raw := func(n int, text string) []byte { return withRaw(sess, h.nonce(sess.SID), n, "env.navigator", text) }
	for i, tc := range []struct {
		name   string
		body   []byte
		status int
		mib    uint64
	}{
		{"blobRefs of zeros", []byte(strings.Replace(string(valid(1)), `"raw"`, `"blobRefs":`+zeros+`,"raw"`, 1)), 400, 250},
		{"permissions of zeros", withMember(valid(2), `"grantedPermissions":`+zeros), 400, 250},
		{"nested objects", raw(3, nested), 200, 800},
		{"objects of one member", raw(4, "["+strings.Repeat(`{"a":0},`, most/2)+"0]"), 200, 800},
		{"zeros", raw(5, zeros), 200, 700},
		{"16 MiB of zeros", raw(6, "["+strings.Repeat("0,", 8*mib-mib)+"0]"), 413, 40},
		{"a string of 8 MiB", raw(7, `"`+strings.Repeat("<", 8*mib)+`"`), 200, 700},
	} {
		wire := gzipped(t, string(tc.body))
		start := time.Now()
		var r reply
		cost := allocated(func() { r = h.do(http.MethodPost, "/collect", wire, nil) })
		if took := time.Since(start); r.status != tc.status || cost > tc.mib || took > time.Minute {
			t.Errorf("%s (%d): %d %.200s, %d MiB, %v", tc.name, i, r.status, r.body, cost, took)
		}
	}
	// What was stored costs the report as little, and the records of it stay readable.
	if cost := allocated(func() {
		if rec := h.demoCall(http.MethodGet, "/v1/report", sess.SID, ""); rec.Code != http.StatusOK {
			t.Errorf("report = %d %s", rec.Code, rec.Body)
		}
	}); cost > 250 {
		t.Errorf("the report cost %d MiB", cost)
	}
	plan := strings.Replace(string(planRequest(t, sess.SID, h.nonce(sess.SID), "", exampleEnv)), `"languages":["en-US","en"]`, `"languages":[`+strings.Repeat("0,", 3500)+`0]`, 1)
	if cost := allocated(func() {
		for range 100 {
			refuse(t, h.do(http.MethodPost, "/plan", []byte(plan), nil), http.StatusBadRequest, "invalid-plan-request")
		}
	}); cost > 250 {
		t.Errorf("100 plan requests of %d bytes cost %d MiB", len(plan), cost)
	}
}

// The report reads the parts of a raw value that it shows, and none of a raw value of more than
// 256 KiB (server-ingest-api-r8-1).
func TestReportReadsWhatItShows(t *testing.T) {
	visit := func(t *testing.T, navigator string) map[string]any {
		t.Helper()
		h := demoHarness(t)
		h.openConn(0x0a0a)
		sess := h.session()
		body := withRaw(sess, sess.Nonce, 1, "env.navigator", navigator)
		if status, _, raw := h.collect(body, nil); status != http.StatusOK {
			t.Fatalf("payload = %d %s", status, raw)
		}
		return h.report(sess.SID)
	}
	ua := `{"userAgent":"Mozilla/5.0 (Windows NT 10.0) Firefox/159.0","languages":["ko",7,{"x":1},"en"],"x":`
	doc := visit(t, ua+`[`+strings.Repeat(`{"a":0},`, 30_000)+`0]}`)
	env, _ := at(doc, "browser", "environment", "value").(map[string]any)
	if env["browser"] != "Firefox 159" || !reflect.DeepEqual(env["languages"], []any{"ko", "en"}) {
		t.Errorf("environment = %v", at(doc, "browser", "environment"))
	}
	doc = visit(t, ua+`"`+strings.Repeat("x", 256<<10)+`"}`)
	if at(doc, "browser", "environment", "status") != "missing" || at(doc, "browser", "environment", "reason") != "unavailable" ||
		!strings.Contains(fmt.Sprint(at(doc, "browser", "environment", "detail")), "more data than") {
		t.Errorf("environment of a large raw value = %v", at(doc, "browser", "environment"))
	}
	for raw, want := range map[string]any{
		`{"a":{"b":[1,"x",null,true,{"c":2},[3]],"d":1},"e":{"x":{"f":1},"y":2}}`: object{"a": object{"b": []any{1.0, "x", nil, true, nil, nil}}, "e": object{"x": object{"f": 1.0}, "y": 2.0}},
		`{"a":[1],"e":[]}`: object{"a": nil, "e": nil}, `{"a":7,"e":"text"}`: object{"a": 7.0, "e": "text"}, `{}`: object{},
		`[1]`: nil, `null`: nil, `"x"`: "x", `{`: nil, ``: nil,
	} {
		sh := member("a", member("b", each(leaf))).with("e", every(members("f")))
		if got := sh.read(json.RawMessage(raw)); !reflect.DeepEqual(got, want) {
			t.Errorf("%s reads %v, want %v", raw, got, want)
		}
	}
}

// readCounting counts the reads of one blob.
type readCounting struct {
	store.Blobs
	mu    sync.Mutex
	reads map[string]int
}

func (b *readCounting) Get(ctx context.Context, d string) ([]byte, error) {
	b.mu.Lock()
	b.reads[d]++
	b.mu.Unlock()
	time.Sleep(time.Millisecond)
	return b.Blobs.Get(ctx, d)
}

// What a report shows of a manifest is read once, however many poll it, and goes with its session
// (server-ingest-api-r8-1).
func TestReportViewsAreKeptOnce(t *testing.T) {
	var counted *readCounting
	h := newHarnessOver(t, func(c *Config) { c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin} },
		func(mem *store.MemoryBlobs, _ func() time.Time) store.Blobs {
			counted = &readCounting{Blobs: mem, reads: map[string]int{}}
			return counted
		})
	sid := h.visitBrowser(1)
	signals := func() string {
		f, _ := fileEntry(h.manifest(sid), "client/signals.jsonl")
		return f.SHA256
	}
	poll := func() {
		t.Helper()
		var wg sync.WaitGroup
		for range 8 {
			wg.Go(func() {
				if rec := h.demoCall(http.MethodGet, "/v1/report", sid, ""); rec.Code != http.StatusOK {
					t.Errorf("report = %d %s", rec.Code, rec.Body)
				}
			})
		}
		wg.Wait()
	}
	digest := signals()
	before := counted.reads[digest]
	poll()
	poll()
	if n := counted.reads[digest] - before; n != 1 {
		t.Errorf("client/signals.jsonl was read %d times for 16 reports", n)
	}
	v := &h.svc.views
	if len(v.views[sid]) != 1 || v.used == 0 {
		t.Errorf("views %v of %d bytes", v.views[sid], v.used)
	}
	// Other evidence makes another view, in place of the old one.
	old := v.used
	h.collect(payloadWith(sid, h.nonce(sid), uuid(2), browserRecords()), nil)
	poll()
	if len(v.views[sid]) != 1 || v.used > old+64 {
		t.Errorf("after another payload: views %v of %d bytes, %d before", v.views[sid], v.used, old)
	}
	h.analyse(sid, map[string]string{"browserFP": "aa"}, nil)
	poll()
	if len(v.views[sid]) != 2 {
		t.Errorf("with an analysis: views %v", v.views[sid])
	}
	other := h.visitBrowser(3)
	h.demoCall(http.MethodGet, "/v1/report", other, "")
	if rec := h.demoCall(http.MethodDelete, "/v1/report", sid, ""); rec.Code != http.StatusOK || len(v.views[sid]) != 0 || len(v.views) != 1 {
		t.Errorf("after DELETE = %d: views %v", rec.Code, v.views)
	}
	h.now = h.now.Add(61 * time.Minute)
	if _, err := h.svc.SweepRetention(context.Background()); err != nil || len(v.views) != 0 || v.used != 0 {
		t.Errorf("after the sweep: views %v of %d bytes, %v", v.views, v.used, err)
	}
	if g := h.svc.parsing; g.free != g.total {
		t.Errorf("%d of %d values are still taken", g.total-g.free, g.total)
	}
}

type testView int64

func (v testView) size() int64 { return int64(v) - viewOverhead }

func TestViewCache(t *testing.T) {
	ctx := context.Background()
	c := &viewCache{max: 100 << 10}
	built := 0
	load := func(sid, kind, key string, size int64) sized {
		t.Helper()
		v, err := c.load(ctx, sid, kind, key, func() (sized, error) { built++; return testView(size), nil })
		if err != nil || v != testView(size) {
			t.Errorf("load: %v, %v", v, err)
		}
		return v
	}
	check := func(what string, builds int, used int64, sids ...string) {
		t.Helper()
		got := slices.Sorted(maps.Keys(c.views))
		if built != builds || c.used != used || !slices.Equal(got, sids) {
			t.Errorf("%s: built %d, %d bytes, sessions %v; want %d, %d, %v", what, built, c.used, got, builds, used, sids)
		}
	}
	load("a", "x", "1", 40<<10)
	load("a", "x", "1", 40<<10)
	check("twice", 1, 40<<10, "a")
	load("a", "x", "2", 30<<10)
	check("another content", 2, 30<<10, "a")
	load("a", "y", "1", 10<<10)
	load("b", "x", "1", 50<<10)
	check("more", 4, 90<<10, "a", "b")
	load("c", "x", "1", 20<<10) // the oldest goes
	check("past the bound", 5, 80<<10, "a", "b", "c")
	load("d", "x", "1", 101<<10)
	check("more than the bound", 6, 80<<10, "a", "b", "c")
	c.drop("b")
	c.drop("nobody")
	check("dropped", 6, 30<<10, "a", "c")
	if _, err := c.load(ctx, "e", "x", "1", func() (sized, error) { return nil, errors.New("no") }); err == nil {
		t.Error("no error")
	}
	load("e", "x", "1", 2<<10)
	check("after an error", 7, 32<<10, "a", "c", "e")
	for i := range 2000 {
		load(fmt.Sprintf("s%04d", i), "x", "1", 10<<10)
	}
	if c.used > c.max || len(c.views) != 10 || len(c.oldest) > 100 {
		t.Errorf("after many: %d bytes, %d sessions, %d entries", c.used, len(c.views), len(c.oldest))
	}

	// One caller builds what several ask for, and those that leave do not wait.
	var calls atomic.Int32
	release := make(chan struct{})
	var wg sync.WaitGroup
	for range 5 {
		wg.Go(func() {
			v, err := c.load(ctx, "f", "x", "1", func() (sized, error) { calls.Add(1); <-release; return testView(5 << 10), nil })
			if err != nil || v != testView(5<<10) {
				t.Errorf("together: %v, %v", v, err)
			}
		})
	}
	for calls.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	gone, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := c.load(gone, "f", "x", "1", nil); !errors.Is(err, context.Canceled) {
		t.Errorf("one that left: %v", err)
	}
	close(release)
	wg.Wait()
	if calls.Load() != 1 || len(c.flights) != 0 {
		t.Errorf("built %d times, %d on their way", calls.Load(), len(c.flights))
	}
}

// failingKeys fails the reads or writes of keys with an ending, once armed.
type failingKeys struct {
	store.Backend
	get, set string
	armed    atomic.Bool
}

func (b *failingKeys) Get(ctx context.Context, key string) ([]byte, bool, error) {
	if b.get != "" && b.armed.Load() && strings.HasSuffix(key, b.get) {
		return nil, false, errors.New("test: the backend failed")
	}
	return b.Backend.Get(ctx, key)
}

func (b *failingKeys) Set(ctx context.Context, key string, value []byte, ttl time.Duration) error {
	if b.set != "" && b.armed.Load() && strings.HasSuffix(key, b.set) {
		return errors.New("test: the backend failed")
	}
	if strings.HasSuffix(key, ":contributes") {
		b.armed.Store(true)
	}
	return b.Backend.Set(ctx, key, value, ttl)
}

// Once a contribution stands, its visitor gets the cookie, also with an error
// (server-ingest-api-r8-3).
func TestStandingContributionSetsTheCookie(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct{ name, get, set string }{
		{"its state cannot be read", ":revisit", ""},
		{"its retention cannot be filed after the seal", "", ":retain"},
	} {
		h := demoHarness(t)
		failing := &failingKeys{Backend: store.NewMemoryBackend(func() time.Time { return h.now }), get: tc.get, set: tc.set}
		h.over(failing)
		sid := h.visitBrowser(1)
		rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sid, `{"contribute":true}`)
		failing.armed.Store(false)
		failing.get, failing.set = "", ""
		if is, _ := h.st.Contribution(ctx, sid); rec.Code != http.StatusInternalServerError || !is {
			t.Fatalf("%s: %d %s, contributed %v", tc.name, rec.Code, rec.Body, is)
		}
		cookies := rec.Result().Cookies()
		if len(cookies) != 1 || cookies[0].Name != FirstPartyCookie || cookies[0].MaxAge != 30*24*3600 {
			t.Fatalf("%s: cookies %v", tc.name, cookies)
		}
		// It is a handle: it withdraws the contribution without the session's cookie.
		if rec := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", "", cookies[0].Value, `{"contribute":false}`); rec.Code != http.StatusOK {
			t.Errorf("%s: opt-out = %d %s", tc.name, rec.Code, rec.Body)
		}
		if is, _ := h.st.Contribution(ctx, sid); is {
			t.Errorf("%s: still contributed", tc.name)
		}
	}
}

// A plan asks for research signals at T4 alone (contracts-api-r8-4).
func TestResearchSignalsAreForT4(t *testing.T) {
	h := newHarness(t, nil)
	for level := range tierRank {
		for _, m := range h.svc.eligibleAt(level) {
			if m.Status == "research" && level != "T4" {
				t.Errorf("a %s plan asks for %s", level, m.ID)
			}
		}
	}
	has := func(level, id string) bool {
		return slices.ContainsFunc(h.svc.eligibleAt(level), func(m contract.SignalMeta) bool { return m.ID == id })
	}
	if !has("T4", "ext.dom-traces") || has("", "audio.decode") {
		t.Error("ext.dom-traces is not planned at T4, or audio.decode by default")
	}
}

// Parsing waits for room in the gate by the values of a body, or by its bytes when they say more.
func TestParsingIsWeighed(t *testing.T) {
	for body, want := range map[string]int64{
		`{"a":[1,{"b":2},"[,{\",{"]}`: 5, `[]`: 1, `[1,2,3]`: 3, `"{,["`: 0, ``: 0,
	} {
		if n := valuesOf(t, []byte(body)); n != want {
			t.Errorf("%s holds %d values, not %d", body, n, want)
		}
	}
	l := DefaultLimits()
	for _, tc := range [][3]int64{{20_000, 1_400_000, 33_378}, {400_000, 1 << 20, 400_000}, {10, l.MaxBody, l.MaxValues}, {0, 0, 0}} {
		if got := l.parseWeight(tc[0], tc[1]); got != tc[2] {
			t.Errorf("%d values in %d bytes weigh %d, not %d", tc[0], tc[1], got, tc[2])
		}
	}
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	leave, err := h.svc.parsing.enter(context.Background(), parsedValues-50_000)
	if err != nil {
		t.Fatal(err)
	}
	post := func(body []byte) reply { return h.do(http.MethodPost, "/collect", body, nil) }
	if r := post(withRaw(sess, sess.Nonce, 1, "env.navigator", "["+strings.Repeat("0,", 40_000)+"0]")); r.status != http.StatusOK {
		t.Errorf("a body that fits = %d %s", r.status, r.body)
	}
	for i, raw := range []string{"[" + strings.Repeat("0,", 60_000) + "0]", `"` + strings.Repeat("x", 3*mib) + `"`} {
		body := withRaw(sess, h.nonce(sess.SID), i+2, "env.navigator", raw)
		done := make(chan reply, 1)
		go func() { done <- post(body) }()
		select {
		case r := <-done:
			t.Errorf("body %d did not wait: %d %.200s", i, r.status, r.body)
			continue
		case <-time.After(50 * time.Millisecond):
		}
		leave()
		if r := <-done; r.status != http.StatusOK {
			t.Errorf("body %d = %d %s", i, r.status, r.body)
		}
		if leave, err = h.svc.parsing.enter(context.Background(), parsedValues-50_000); err != nil {
			t.Fatal(err)
		}
	}
	leave()
}
