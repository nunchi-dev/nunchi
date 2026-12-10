package ingest

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Findings of review round 9.

// from sends a request from an address.
func (h *harness) from(addr, method, path string, body []byte) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	req.RemoteAddr = addr
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return rec
}

// realPayload is a payload of the size and shape of a full run of the SDK: 1.4 MB with 32 inline
// blobs and about 20,000 JSON values.
func realPayload(t *testing.T, sid, nonce, id string) []byte {
	t.Helper()
	var blobs []map[string]any
	for range 32 {
		data := make([]byte, 28<<10)
		rand.Read(data)
		digest := store.Digest(data)
		blobs = append(blobs, map[string]any{"ref": digest, "sha256": digest, "mediaType": "application/octet-stream",
			"bytes": len(data), "encoding": "base64", "data": base64.StdEncoding.EncodeToString(data)})
	}
	var records []map[string]any
	for i := range 80 {
		raw := map[string]any{}
		for j := range 125 {
			raw[fmt.Sprintf("member%03d", j)] = []any{i, "value"}
		}
		records = append(records, record(fmt.Sprintf("env.signal-%d", i), raw))
	}
	var doc map[string]any
	if err := json.Unmarshal(payloadWith(sid, nonce, id, records), &doc); err != nil {
		t.Fatal(err)
	}
	doc["blobs"] = blobs
	body, _ := json.Marshal(doc)
	if n := valuesOf(t, body); n < 15_000 || len(body) < 1<<20 {
		t.Fatalf("%d values in %d bytes", n, len(body))
	}
	return gzipped(t, string(body))
}

// manyNames is the text of an object of n members with names of about size bytes.
func manyNames(n, size int) string {
	var b strings.Builder
	prefix := strings.Repeat("n", max(0, size-7))
	for i := range n {
		sep := ","
		if i == 0 {
			sep = "{"
		}
		fmt.Fprintf(&b, `%s"%s%07d":0`, sep, prefix, (i*7919)%n)
	}
	return b.String() + "}"
}

// collidingArrays is an array of 40 arrays of 9,700 numbers, and then 40 empty arrays that lie in
// one another differently. The hash of the schema library leaves that out, so it compares each with
// each, and the numbers exactly. (Subnormal numbers would be slower still, but Go before 1.27
// takes 9 µs to read each of them.)
func collidingArrays() string {
	var arrays []string
	for i := range 40 {
		end := strings.Repeat("[", i+1) + strings.Repeat("]", i+1) + strings.Repeat(",[]", 39-i)
		arrays = append(arrays, "["+strings.Repeat("1e-300,", 9700)+"["+end+"]]")
	}
	return "[" + strings.Join(arrays, ",") + "]"
}

// quadraticFonts is a render.fonts value of 60,000 baseline numbers and nearly 13,000 fonts.
func quadraticFonts() string {
	var fonts strings.Builder
	for i := range 12_700 { // as many as fit in the 256 KiB that are read
		if i > 0 {
			fonts.WriteByte(',')
		}
		fmt.Fprintf(&fonts, `"%04x":[0]`, i)
	}
	return `{"probeSets":{"fpjs-52":{"baseline":{"monospace":[` + strings.Repeat("0,", 60_000) + `0]},"fonts":{` + fonts.String() + `}}}}`
}

// One network sends the worst bodies of the reviews as fast as it may, to a server of two CPUs,
// and another one's pages go on as if it were not there (the server-ingest-api-r7-2 and
// contracts-api-r8-1 family).
func TestOneNetworkDoesNotHoldUpAnother(t *testing.T) {
	if testing.Short() {
		t.Skip("takes seconds")
	}
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(2))
	h := newHarness(t, func(c *Config) {
		c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin}
		c.Rates = DefaultRates()
	})
	// The attacker's bodies, each of a session of its own: what is refused keeps its nonce, and
	// what is stored is parsed again as a duplicate.
	var bodies [][]byte
	var reports []string
	for i := range 12 {
		sess := h.session()
		base := withRaw(sess, sess.Nonce, i, "env.navigator", "{}")
		switch i % 6 {
		case 0:
			bodies = append(bodies, gzipped(t, strings.Replace(string(base), `"raw":{}`, `"raw":`+manyNames(100_000, 150), 1)))
		case 1:
			bodies = append(bodies, gzipped(t, strings.Replace(string(base), `"raw":{}`, `"raw":`+manyNames(1000, 15<<10), 1)))
		case 2:
			bodies = append(bodies, gzipped(t, strings.Replace(string(base), `"raw":{}`, `"raw":`+manyNames(390_000, 8), 1)))
		case 3:
			bodies = append(bodies, gzipped(t, string(withMember(base, `"grantedPermissions":`+collidingArrays()))))
		case 4: // a heartbeat with signals
			text := strings.Replace(string(base), `"raw":{}`, `"raw":`+manyNames(16_000, 1000), 1)
			bodies = append(bodies, gzipped(t, strings.Replace(text, `"mode":"full"`, `"mode":"heartbeat"`, 1)))
		case 5:
			if rec := h.from("192.0.2.10:1", http.MethodPost, "/collect", gzipped(t, strings.Replace(string(withRaw(sess, sess.Nonce, i, "render.fonts", "{}")), `"raw":{}`, `"raw":`+quadraticFonts(), 1))); rec.Code != http.StatusOK {
				t.Fatalf("fonts = %d %s", rec.Code, rec.Body)
			}
			// More evidence, for the report's view to read.
			filler := withRaw(sess, h.nonce(sess.SID), i+100, "env.navigator", `"`+strings.Repeat("x", 7*mib)+`"`)
			if rec := h.from("192.0.2.10:1", http.MethodPost, "/collect", gzipped(t, string(filler))); rec.Code != http.StatusOK {
				t.Fatalf("filler = %d %s", rec.Code, rec.Body)
			}
			reports = append(reports, sess.SID)
		}
	}

	const visitor = "198.51.100.9:4000"
	open := func() (sess SessionResponse) {
		rec := h.from(visitor, http.MethodPost, "/session", nil)
		if err := json.Unmarshal(rec.Body.Bytes(), &sess); err != nil || rec.Code != http.StatusOK {
			t.Fatalf("POST /session = %d %s", rec.Code, rec.Body)
		}
		return sess
	}
	const pages = 12
	var visits []SessionResponse
	var payloads [][]byte
	for i := range pages {
		visits = append(visits, open())
		payloads = append(payloads, realPayload(t, visits[i].SID, visits[i].Nonce, uuid(1000+i)))
	}

	stop := make(chan struct{})
	var wg sync.WaitGroup
	var sent, parsed, limited atomic.Int64
	for i := range 2 * len(bodies) {
		wg.Go(func() {
			for n := 0; ; n++ {
				select {
				case <-stop:
					return
				default:
				}
				rec := h.from("192.0.2.10:1", http.MethodPost, "/collect", bodies[(i+n)%len(bodies)])
				if sent.Add(1); rec.Code == http.StatusTooManyRequests {
					limited.Add(1)
					time.Sleep(time.Millisecond)
				} else {
					parsed.Add(1)
				}
			}
		})
	}
	for _, sid := range reports {
		wg.Go(func() {
			for n := 0; ; n++ {
				select {
				case <-stop:
					return
				default:
				}
				h.demoCall(http.MethodPut, "/v1/report/contribution", sid, fmt.Sprintf(`{"contribute":%v}`, n%2 == 0))
				h.demoCall(http.MethodGet, "/v1/report", sid, "")
			}
		})
	}
	var plan, collect time.Duration // the longest
	for i, sess := range visits {
		time.Sleep(100 * time.Millisecond)
		start := time.Now()
		rec := h.from(visitor, http.MethodPost, "/plan", planRequest(t, sess.SID, sess.Nonce, "", exampleEnv))
		plan = max(plan, time.Since(start))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"full"`) {
			t.Errorf("plan %d = %d %s", i, rec.Code, rec.Body)
		}
		start = time.Now()
		rec = h.from(visitor, http.MethodPost, "/collect", payloads[i])
		collect = max(collect, time.Since(start))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"stored"`) {
			t.Errorf("payload %d = %d %s", i, rec.Code, rec.Body)
		}
	}
	close(stop)
	wg.Wait()
	t.Logf("another network sent %d bodies, %d of them refused by a rate; a plan took at most %v and a payload %v", sent.Load(), limited.Load(), plan, collect)
	if parsed.Load() < 5 {
		t.Errorf("the attack is none: %d bodies were parsed", parsed.Load())
	}
	slack := time.Duration(1)
	if raceDetector {
		slack = 8
	}
	if plan > slack*200*time.Millisecond || collect > slack*2*time.Second {
		t.Errorf("a plan took %v and a payload %v", plan, collect)
	}
}

// waitFor waits until a gate's state is as asked.
func (g *gate) waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		g.mu.Lock()
		is := ok()
		g.mu.Unlock()
		if is {
			return
		} else if time.Now().After(deadline) {
			t.Fatalf("not %s", what)
		}
	}
}

// Of a network, one piece of work is inside the gate or in its queue, whatever the others do.
func TestGateKnowsNetworks(t *testing.T) {
	ctx := context.Background()
	g := newGate(10, 0)
	enter := func(network string, weight int64) func() {
		t.Helper()
		leave, err := g.enter(ctx, network, weight)
		if err != nil {
			t.Fatal(err)
		}
		return leave
	}
	order := make(chan string, 10)
	later := func(name, network string, weight int64) {
		go func() {
			leave, err := g.enter(ctx, network, weight)
			if err != nil {
				name += " " + err.Error()
			}
			order <- name
			if err == nil {
				leave()
			}
		}()
	}
	waiting := func(network string) int {
		if l := g.lines[network]; l != nil {
			return len(l.waiting)
		}
		return 0
	}
	first := enter("a", 4)
	for i := range 3 { // however little they weigh
		later(fmt.Sprint("a", i), "a", 1)
		g.waitFor(t, "in line", func() bool { return waiting("a") == i+1 && len(g.queue) == 0 })
	}
	enter("b", 4)()                           // another network's goes by
	enter("", 6)()                            // and work of none
	big := enter("c", 6)                      // the gate is full
	for i, name := range []string{"d", "e"} { // and others wait for room
		later(name, name, 10)
		g.waitFor(t, "in the queue", func() bool { return len(g.queue) == i+1 })
	}
	first()
	// a0 takes its place at the end of the queue, not before d.
	g.waitFor(t, "in the queue", func() bool { return len(g.queue) == 3 && waiting("a") == 2 })
	big()
	var got []string
	for range 5 {
		got = append(got, <-order)
	}
	if !slices.Equal(got, []string{"d", "e", "a0", "a1", "a2"}) {
		t.Errorf("order %v", got)
	}

	// One that gives up in line, and one in the queue.
	first = enter("a", 10)
	gone, cancel := context.WithCancel(ctx)
	errs := make(chan error, 3)
	try := func(c context.Context, network string) {
		go func() {
			leave, err := g.enter(c, network, 10)
			if err == nil {
				leave()
			}
			errs <- err
		}()
	}
	try(gone, "a")
	g.waitFor(t, "in line", func() bool { return waiting("a") == 1 })
	try(gone, "b")
	g.waitFor(t, "in the queue", func() bool { return len(g.queue) == 1 })
	later("b behind", "b", 10)
	g.waitFor(t, "in line", func() bool { return waiting("b") == 1 })
	cancel()
	if a, b := <-errs, <-errs; !errors.Is(a, context.Canceled) || !errors.Is(b, context.Canceled) {
		t.Errorf("those that gave up: %v, %v", a, b)
	}
	g.waitFor(t, "next in the queue", func() bool { return waiting("a") == 0 && waiting("b") == 0 && len(g.queue) == 1 })
	first()
	if name := <-order; name != "b behind" {
		t.Errorf("then %s", name)
	}

	// Never two of one network, never more than the whole, and nothing is left.
	var inside [4]atomic.Int32
	var wg sync.WaitGroup
	for i := range 400 {
		wg.Go(func() {
			n := i % len(inside)
			c, cancel := context.WithTimeout(ctx, time.Duration(i%7)*time.Millisecond)
			defer cancel()
			leave, err := g.enter(c, fmt.Sprint(n), int64(i%5)+1)
			if err != nil {
				return
			}
			if inside[n].Add(1) != 1 {
				t.Error("two of one network are inside")
			}
			time.Sleep(100 * time.Microsecond)
			inside[n].Add(-1)
			leave()
			leave()
		})
	}
	wg.Wait()
	enter("z", 10)()
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.free != g.total || len(g.queue) != 0 {
		t.Errorf("%d of %d free, %d in the queue", g.free, g.total, len(g.queue))
	}
	for network, l := range g.lines {
		if l.busy || len(l.waiting) > 0 {
			t.Errorf("%s: %+v", network, l)
		}
	}
}

// A network has so much measured time inside the gate in each minute.
func TestGateMeasuresTime(t *testing.T) {
	ctx := context.Background()
	g := newGate(10, 30*time.Second)
	now := time.Unix(6000, 0)
	var mu sync.Mutex
	g.now = func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	pass := func(d time.Duration) { mu.Lock(); defer mu.Unlock(); now = now.Add(d) }
	work := func(network string, took time.Duration) error {
		leave, err := g.enter(ctx, network, 1)
		if err != nil {
			return err
		}
		pass(took)
		leave()
		return nil
	}
	spent := func(what string, err error, after time.Duration) {
		t.Helper()
		var he *httpError
		if !errors.As(err, &he) || he.status != http.StatusTooManyRequests || he.retryAfter != after {
			t.Errorf("%s: %+v, want a 429 for %v", what, err, after)
		}
	}
	if err := errors.Join(work("a", 20*time.Second), work("a", 9*time.Second), g.check("a"), work("a", 10*time.Second)); err != nil {
		t.Fatal(err)
	}
	spent("over the budget", g.check("a"), 21*time.Second)
	spent("over the budget", work("a", 0), 21*time.Second)
	if err := errors.Join(g.check("b"), work("b", 0), g.check(""), work("", time.Second), work("", 0), g.check("never")); err != nil {
		t.Errorf("another network: %v", err)
	}
	// Time that passes outside costs nothing, and another minute starts afresh.
	pass(20 * time.Second)
	if err := errors.Join(g.check("a"), work("a", time.Second)); err != nil {
		t.Errorf("in the next minute: %v", err)
	}
	if pass(60 * time.Second); g.check("b") != nil || len(g.lines) != 0 {
		t.Errorf("after another: %d lines", len(g.lines))
	}
	// What waits in line when the time is up is turned away, and work that ends in another minute
	// is of that one.
	now = time.Unix(12000, 0)
	leave, err := g.enter(ctx, "a", 1)
	if err != nil {
		t.Fatal(err)
	}
	errs := make(chan error, 2)
	for range 2 {
		go func() { errs <- work("a", 0) }()
	}
	g.waitFor(t, "in line", func() bool { return len(g.lines["a"].waiting) == 2 })
	pass(70 * time.Second)
	leave()
	spent("in line", <-errs, 50*time.Second)
	spent("in line", <-errs, 50*time.Second)
	if err := work("b", 0); err != nil {
		t.Errorf("another network: %v", err)
	}
}

// A network whose time is up gets 429 before its body is inflated, for reports too; a replay
// harness has no budget.
func TestNetworkWithoutTimeLeft(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, func(c *Config) {
		c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin}
		c.Rates = DefaultRates()
	})
	sid := h.visitBrowser(1)
	var mu sync.Mutex
	now := time.Unix(6000, 0)
	h.svc.parsing.now = func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	use := func(network string) {
		leave, err := h.svc.parsing.enter(ctx, network, 1)
		if err != nil {
			t.Fatal(err)
		}
		now = now.Add(31 * time.Second)
		leave()
	}
	use("192.0.2.0/24")
	before, _ := h.st.Used(ctx, "inflated-prefix", "192.0.2.0/24", time.Minute)
	r := h.do(http.MethodPost, "/collect", payload(sid, h.nonce(sid), payloadOpts{payloadID: uuid(2), signals: []string{"env.screen"}}), nil)
	refuse(t, r, http.StatusTooManyRequests, "rate-limited")
	if after, _ := h.st.Used(ctx, "inflated-prefix", "192.0.2.0/24", time.Minute); after != before || r.header.Get("Retry-After") != "29" {
		t.Errorf("%d bytes were read, Retry-After %q", after-before, r.header.Get("Retry-After"))
	}
	rec := h.demoCall(http.MethodGet, "/v1/report", sid, "")
	refuse(t, reply{status: rec.Code, body: rec.Body.Bytes()}, http.StatusTooManyRequests, "rate-limited")
	if rec.Header().Get("Retry-After") != "29" {
		t.Errorf("report: Retry-After %q", rec.Header().Get("Retry-After"))
	}
	if p := h.plan(sid, h.nonce(sid), "", exampleEnv); p.Mode == "none" { // not of the gate
		t.Errorf("plan = %+v", p)
	}
	now = now.Add(30 * time.Second)
	if rec := h.demoCall(http.MethodGet, "/v1/report", sid, ""); rec.Code != http.StatusOK {
		t.Errorf("in the next minute: report = %d %s", rec.Code, rec.Body)
	}
}

// A view is built for those who wait for it, and no further (server-ingest-api-r9-1, r9-2).
func TestViewsEndWithTheirRequests(t *testing.T) {
	c := &viewCache{max: 1 << 20}
	started, ended := make(chan context.Context, 1), make(chan error, 1)
	build := func(ctx context.Context) (sized, error) {
		started <- ctx
		<-ctx.Done()
		ended <- ctx.Err()
		return nil, ctx.Err()
	}
	a, leaveA := context.WithCancel(context.Background())
	b, leaveB := context.WithCancel(context.Background())
	errs := make(chan error, 2)
	ask := func(ctx context.Context) {
		go func() {
			_, err := c.load(ctx, "s", "k", "1", build)
			errs <- err
		}()
	}
	ask(a)
	building := <-started
	ask(b)
	for waiting := 0; waiting < 2; time.Sleep(time.Millisecond) {
		c.mu.Lock()
		for _, f := range c.flights {
			waiting = f.waiting
		}
		c.mu.Unlock()
	}
	leaveA()
	if err := <-errs; !errors.Is(err, context.Canceled) || building.Err() != nil {
		t.Errorf("the first left: %v, building %v", err, building.Err())
	}
	leaveB()
	if err := <-errs; !errors.Is(err, context.Canceled) {
		t.Errorf("the second left: %v", err)
	}
	if err := <-ended; !errors.Is(err, context.Canceled) {
		t.Errorf("the build ended with %v", err)
	}
	// Whoever asks next gets a view of its own.
	if v, err := c.load(context.Background(), "s", "k", "1", func(context.Context) (sized, error) { return testView(2048), nil }); err != nil || v != testView(2048) {
		t.Errorf("then %v, %v", v, err)
	}
	if v, err := c.load(context.Background(), "s", "k", "2", func(context.Context) (sized, error) { panic("boom") }); v != nil || err == nil || !strings.Contains(err.Error(), "boom") {
		t.Errorf("a panic: %v, %v", v, err)
	}
	if len(c.flights) != 0 {
		t.Errorf("%d flights are left", len(c.flights))
	}
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	if _, _, err := readClient(gone, []byte("{}\n{}\n")); !errors.Is(err, context.Canceled) {
		t.Errorf("reading for no one: %v", err)
	}
}

// The slow shapes of the reviews are quick (server-ingest-api-r9-1, r9-3, contracts-api-r8-1).
func TestSlowShapes(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.Rates = Rates{Window: time.Minute} })
	h.openConn(0x0a0a)
	sess := h.session()
	post := func(body []byte) reply { return h.do(http.MethodPost, "/collect", body, nil) }
	quick := func(what string, f func()) {
		t.Helper()
		most := 4 * time.Second
		if raceDetector {
			most *= 8
		}
		start := time.Now()
		if f(); time.Since(start) > most {
			t.Errorf("%s took %v", what, time.Since(start))
		}
	}
	for i, names := range []string{manyNames(1000, 8<<10), manyNames(50_000, 150)} {
		quick("member names", func() {
			if r := post(withRaw(sess, h.nonce(sess.SID), i, "env.navigator", names)); r.status != http.StatusOK {
				t.Errorf("names = %d %s", r.status, r.body)
			}
		})
	}
	other := h.session()
	quick("arrays as permissions", func() {
		body := withRaw(other, other.Nonce, 3, "env.navigator", "{}")
		refuse(t, post(withMember(body, `"grantedPermissions":`+collidingArrays())), http.StatusBadRequest, "invalid-payload")
		refuse(t, post(withMember(body, `"grantedPermissions":["x",7]`)), http.StatusBadRequest, "invalid-payload")
	})
	if r := post(withRaw(other, other.Nonce, 4, "render.fonts", quadraticFonts())); r.status != http.StatusOK {
		t.Fatalf("fonts = %d %s", r.status, r.body)
	}
	quick("a report of fonts", func() {
		if rec := h.demoCall(http.MethodGet, "/v1/report", other.SID, ""); rec.Code != http.StatusOK {
			t.Errorf("report = %d %s", rec.Code, rec.Body)
		}
	})
	fonts := func(baseline, fonts string) any {
		ev := &evidenceView{client: map[string]*clientRecord{"render.fonts": {OK: true}}}
		raw := `{"probeSets":{"fpjs-52":{"baseline":` + baseline + `,"fonts":` + fonts + `}}}`
		ev.client["render.fonts"].raw, _ = shownClient["render.fonts"].read(json.RawMessage(raw)).(object)
		v, _ := fontsValue(ev)["value"].(object)
		return fmt.Sprint(v["detected"], v["tested"])
	}
	if n := numbers(make([]any, 9), 8); n != nil {
		t.Errorf("a long measure is %v", n)
	}
	if n := numbers([]any{float64(1), "x", float64(2)}, 8); !slices.Equal(n, []float64{1, 2}) {
		t.Errorf("a measure is %v", n)
	}
	const base = `{"monospace":[10,20],"sans-serif":[11,20],"serif":[12,20]}`
	for in, want := range map[string]string{
		`{"A":[[10,20],[11,20],[12,20]],"B":[[10,20],[11,20],[13,20]],"C":[[9,20]],"D":[],"E":7}`: "[B C] 5",
		`{"A":[[10,20],[11,20],[12,20],[1,1]]}`:                                                   "[] 1", // a fourth base is none of the three
		`{"A":[[` + strings.Repeat("0,", 100) + `0]]}`:                                            "[A] 1",
	} {
		if got := fonts(base, in); got != want {
			t.Errorf("%.60s: %v, want %s", in, got, want)
		}
	}
}

// storeDown is down, once armed, from the write of a contribution on.
type storeDown struct {
	store.Backend
	armed, down atomic.Bool
}

func (b *storeDown) err() error {
	if b.down.Load() {
		return errors.New("test: the backend is down")
	}
	return nil
}

func (b *storeDown) Get(ctx context.Context, key string) ([]byte, bool, error) {
	if err := b.err(); err != nil {
		return nil, false, err
	}
	return b.Backend.Get(ctx, key)
}

func (b *storeDown) Set(ctx context.Context, key string, value []byte, ttl time.Duration) error {
	if err := b.err(); err != nil {
		return err
	}
	err := b.Backend.Set(ctx, key, value, ttl)
	if strings.HasSuffix(key, ":contributes") && b.armed.CompareAndSwap(true, false) {
		b.down.Store(true) // from here on
	}
	return err
}

// When it is not known whether a contribution stands, its visitor gets the cookie
// (server-ingest-api-r8-3).
func TestUnknownContributionSetsTheCookie(t *testing.T) {
	h := demoHarness(t)
	b := &storeDown{Backend: store.NewMemoryBackend(func() time.Time { return h.now })}
	h.over(b)
	sid := h.visitBrowser(1)
	b.armed.Store(true)
	rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sid, `{"contribute":true}`)
	b.down.Store(false)
	cookies := rec.Result().Cookies()
	if is, _ := h.st.Contribution(context.Background(), sid); rec.Code != http.StatusInternalServerError || !is || len(cookies) != 1 || cookies[0].Name != FirstPartyCookie {
		t.Fatalf("opt-in = %d %s, contributed %v, cookies %v", rec.Code, rec.Body, is, cookies)
	}
	if rec := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", "", cookies[0].Value, `{"contribute":false}`); rec.Code != http.StatusOK {
		t.Errorf("opt-out with that cookie = %d %s", rec.Code, rec.Body)
	}
}

// A failure is logged although the client left; its leaving is not (server-ingest-api-r9-4).
func TestFailuresAreLoggedWithoutAClient(t *testing.T) {
	var log bytes.Buffer
	h := newHarness(t, func(c *Config) { c.Logger = slog.New(slog.NewTextHandler(&log, nil)) })
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	for _, tc := range []struct {
		ctx    context.Context
		err    error
		logged bool
	}{
		{gone, errors.New("disk full"), true}, {gone, fmt.Errorf("store: %w", io.ErrUnexpectedEOF), true},
		{gone, context.Canceled, false}, {gone, fmt.Errorf("store: %w", context.DeadlineExceeded), false},
		{context.Background(), context.DeadlineExceeded, true}, {context.Background(), errors.New("disk full"), true},
	} {
		log.Reset()
		h.svc.respondErr(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/collect", nil).WithContext(tc.ctx), tc.err)
		if got := strings.Contains(log.String(), tc.err.Error()); got != tc.logged {
			t.Errorf("%v of a client that left (%v): logged %v", tc.err, tc.ctx.Err(), got)
		}
	}
}

// A payload is written in canonical form once, and the same as ever.
func TestCanonicalPayload(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	data := []byte("blob \x00 content")
	digest := store.Digest(data)
	inline := map[string]any{"ref": digest, "sha256": digest, "mediaType": "a/b", "bytes": len(data), "encoding": "base64", "data": base64.StdEncoding.EncodeToString(data)}
	upload := map[string]any{"ref": strings.Repeat("cd", 32), "sha256": strings.Repeat("cd", 32), "mediaType": "a/b", "bytes": 7, "encoding": "upload"}
	body := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.screen", "env.navigator"}, blobs: []map[string]any{upload, inline}})
	p, stored, err := h.svc.decodePayload(body)
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Replace(string(body), `"data":"`+inline["data"].(string)+`",`, "", 1)
	want = strings.Replace(want, `"value":1.50`, `"value":1.5`, 1)
	if got := strings.TrimSuffix(string(stored.doc), "\n"); got != want {
		t.Errorf("stored\n%s, want\n%s", got, want)
	}
	lines := strings.Split(strings.TrimSpace(string(stored.lines)), "\n")
	if len(lines) != 2 || !strings.Contains(want, `"signals":[`+lines[0]+","+lines[1]+"]") {
		t.Errorf("lines %q", lines)
	}
	if len(p.Blobs) != 2 || p.Blobs[0].Data != "" || p.Blobs[1].Data != inline["data"] || len(p.Signals) != 2 || p.Signals[1].ID != "env.navigator" {
		t.Errorf("payload %+v", p)
	}
	if stored.size != int64(len(body)) {
		t.Errorf("size %d of %d", stored.size, len(body))
	}
}
