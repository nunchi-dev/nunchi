package ingest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Findings of review round 10.

// waitFor waits until the state of the networks is as asked.
func (ns *networks) waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		ns.mu.Lock()
		is := ok()
		ns.mu.Unlock()
		if is {
			return
		} else if time.Now().After(deadline) {
			t.Fatalf("not %s", what)
		}
	}
}

func (ns *networks) waiting(name string) int {
	if n := ns.m[name]; n != nil {
		return len(n.waiting)
	}
	return 0
}

// take takes a turn of a network.
func (ns *networks) take(t *testing.T, name string) *turn {
	t.Helper()
	turn, err := ns.enter(context.Background(), name, false)
	if err != nil {
		t.Fatal(err)
	}
	return turn
}

// A network has one turn at a time, in the order in which its work came, and no other network
// waits for it.
func TestTurnsOfNetworks(t *testing.T) {
	ctx := context.Background()
	ns := newNetworks(Rates{})
	first := ns.take(t, "a")
	order, errs := make(chan int, 10), make(chan error, 10)
	gone, cancel := context.WithCancel(ctx)
	for i, c := range []context.Context{ctx, gone, ctx, ctx} {
		go func() {
			turn, err := ns.enter(c, "a", false)
			if err != nil {
				errs <- err
				return
			}
			order <- i
			turn.leave()
		}()
		ns.waitFor(t, "in line", func() bool { return ns.waiting("a") == i+1 })
	}
	ns.take(t, "b").leave()
	ns.take(t, "").leave()
	if _, ok := ns.try("a"); ok {
		t.Error("two turns of a network")
	}
	other, ok := ns.try("c")
	if !ok {
		t.Error("no turn of a network at rest")
	}
	cancel()
	if err := <-errs; !errors.Is(err, context.Canceled) {
		t.Errorf("one that gave up: %v", err)
	}
	first.leave()
	first.leave() // once
	if got := []int{<-order, <-order, <-order}; !slices.Equal(got, []int{0, 2, 3}) {
		t.Errorf("order %v", got)
	}
	other.leave()

	var inside [4]atomic.Int32
	var wg sync.WaitGroup
	for i := range 400 {
		wg.Go(func() {
			n := i % len(inside)
			c, cancel := context.WithTimeout(ctx, time.Duration(i%7)*time.Millisecond)
			defer cancel()
			turn, err := ns.enter(c, fmt.Sprint(n), i%3 == 0)
			if err != nil {
				return
			}
			if inside[n].Add(1) != 1 {
				t.Error("two turns of one network")
			}
			time.Sleep(100 * time.Microsecond)
			inside[n].Add(-1)
			turn.leave()
		})
	}
	wg.Wait()
	for name, n := range ns.m {
		if n.busy || len(n.waiting) > 0 {
			t.Errorf("%s: %+v", name, n)
		}
	}
}

// testClock is a clock that a test sets.
type testClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *testClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *testClock) pass(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

// is429 checks that err is a 429 to be retried after a time.
func is429(t *testing.T, what string, err error, after time.Duration) {
	t.Helper()
	var he *httpError
	if !errors.As(err, &he) || he.status != http.StatusTooManyRequests || he.retryAfter != after {
		t.Errorf("%s: %+v, want a 429 for %v", what, err, after)
	}
}

// The turns of a network take so much measured time in each minute.
func TestTurnsMeasureTime(t *testing.T) {
	ctx := context.Background()
	ns := newNetworks(Rates{TimePerPrefix: 30 * time.Second})
	clock := &testClock{t: time.Unix(6000, 0)}
	ns.now = clock.now
	work := func(name string, took time.Duration) error {
		turn, err := ns.enter(ctx, name, false)
		if err == nil {
			clock.pass(took)
			turn.leave()
		}
		return err
	}
	if err := errors.Join(work("a", 20*time.Second), work("a", 9*time.Second), ns.check("a")); err != nil {
		t.Fatal(err)
	}
	turn := ns.take(t, "a")
	turn.waits(func() { clock.pass(5 * time.Second) })
	if turn.over() {
		t.Error("a wait counts as work")
	}
	if clock.pass(time.Second); !turn.over() {
		t.Error("what the turn took does not count")
	}
	turn.leave()
	is429(t, "over the budget", ns.check("a"), 25*time.Second)
	is429(t, "over the budget", work("a", 0), 25*time.Second)
	if _, ok := ns.try("a"); ok {
		t.Error("a turn over the budget")
	}
	if turn, err := ns.enter(ctx, "a", true); err != nil {
		t.Errorf("work that must be done: %v", err)
	} else {
		turn.leave()
	}
	if err := errors.Join(ns.check("b"), work("b", 0), ns.check(""), work("", time.Second), work("", 0), ns.check("never")); err != nil {
		t.Errorf("another network: %v", err)
	}
	clock.pass(30 * time.Second) // in the next minute
	if err := errors.Join(ns.check("a"), work("a", time.Second)); err != nil {
		t.Errorf("in the next minute: %v", err)
	}
	if clock.pass(60 * time.Second); ns.check("b") != nil || len(ns.m) != 1 {
		t.Errorf("after another: %d networks", len(ns.m))
	}
	// What waits when the time is up is turned away, but for what must be done. A turn that ends
	// in another minute is of that one.
	clock.t = time.Unix(12000, 0)
	turn = ns.take(t, "a")
	errs, must := make(chan error, 2), make(chan error, 1)
	for range 2 {
		go func() { errs <- work("a", 0) }()
	}
	ns.waitFor(t, "in line", func() bool { return ns.waiting("a") == 2 })
	go func() {
		turn, err := ns.enter(ctx, "a", true)
		turn.leave()
		must <- err
	}()
	ns.waitFor(t, "in line", func() bool { return ns.waiting("a") == 3 })
	clock.pass(70 * time.Second)
	turn.leave()
	is429(t, "in line", <-errs, 50*time.Second)
	is429(t, "in line", <-errs, 50*time.Second)
	if err := <-must; err != nil {
		t.Errorf("work that must be done: %v", err)
	}
}

// Everything that the server does with what a client sent waits for the turn of its network, and
// what it does for another network does not (contracts-api-r8-1, server-ingest-api-r10-1). A plan
// waits for none.
func TestEveryRouteTakesATurn(t *testing.T) {
	h := demoHarness(t)
	sid := h.visitBrowser(1)
	const mine, other = "192.0.2.77:1", "198.51.100.9:1"
	blob := []byte("a blob")
	type call struct {
		method, path, body string
		waits              bool
	}
	calls := []call{
		{http.MethodPost, "/session", "", true},
		{http.MethodPost, "/collect", "{\"\x01\":0}", true},
		{http.MethodPut, "/blobs/" + store.Digest(blob), string(blob), true},
		{http.MethodGet, "/conn", "", true},
		{http.MethodGet, "/v1/report", "", true},
		{http.MethodPut, "/v1/report/contribution", `{"contribute":true}`, true},
		{http.MethodPut, "/v1/report/contribution", `{"contribute":false}`, true},
		{http.MethodPost, "/v1/revisit-tests", "{}", true},
		{http.MethodGet, "/v1/revisit-tests/AAAAAAAAAAAAAAAAAAAAAA/result", "", true},
		{http.MethodPost, "/plan", string(planRequest(t, sid, h.nonce(sid), "", exampleEnv)), false},
		{http.MethodDelete, "/v1/report", "", true},
	}
	send := func(c call, addr string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(c.method, c.path, strings.NewReader(c.body))
		req = req.WithContext(store.WithConnID(req.Context(), h.connID))
		req.RemoteAddr = addr
		req.Header.Set("Cookie", "nunchi_sid="+h.tokens[sid])
		req.Header.Set("Origin", demoOrigin)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		return rec
	}
	for _, c := range calls[:len(calls)-1] { // but the deletion
		if rec := send(c, other); rec.Code >= 500 || rec.Code == http.StatusForbidden || rec.Code == http.StatusTooManyRequests {
			t.Errorf("%s %s = %d %s", c.method, c.path, rec.Code, rec.Body)
		}
	}
	for _, c := range calls {
		what := c.method + " " + c.path
		turn := h.svc.networks.take(t, "192.0.2.0/24")
		done := make(chan *httptest.ResponseRecorder, 1)
		go func() { done <- send(c, mine) }()
		if c.waits {
			h.svc.networks.waitFor(t, what+" in line", func() bool { return h.svc.networks.waiting("192.0.2.0/24") == 1 })
		} else {
			select {
			case rec := <-done:
				done <- rec
			case <-time.After(5 * time.Second):
				t.Errorf("%s waits for a turn", what)
			}
		}
		turn.leave()
		if rec := <-done; rec.Code >= 500 || rec.Code == http.StatusForbidden || rec.Code == http.StatusTooManyRequests {
			t.Errorf("%s = %d %s", what, rec.Code, rec.Body)
		}
	}
	for name, n := range h.svc.networks.m {
		if n.busy || len(n.waiting) > 0 || n.held != 0 {
			t.Errorf("%s: %+v", name, n)
		}
	}
}

// What a network spent its time on gets 429, before its bodies are read. A visitor's opt-out and
// deletion are done, and a plan is given.
func TestNetworkWithoutTimeLeft(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, func(c *Config) {
		c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin}
		c.Rates = DefaultRates()
	})
	sid := h.visitBrowser(1)
	if rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sid, `{"contribute":true}`); rec.Code != http.StatusOK {
		t.Fatalf("opt-in = %d %s", rec.Code, rec.Body)
	}
	clock := &testClock{t: time.Unix(6000, 0)}
	h.svc.networks.now = clock.now
	turn := h.svc.networks.take(t, "192.0.2.0/24")
	clock.pass(31 * time.Second)
	turn.leave()

	for _, path := range []string{"/collect", "/blobs/" + strings.Repeat("ab", 32)} {
		method := http.MethodPost
		if path != "/collect" {
			method = http.MethodPut
		}
		req := httptest.NewRequest(method, path, unread{t})
		req.RemoteAddr = "192.0.2.10:1"
		req.Header.Set("Cookie", "nunchi_sid="+h.tokens[sid])
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		refuse(t, reply{status: rec.Code, body: rec.Body.Bytes()}, http.StatusTooManyRequests, "rate-limited")
		if got := rec.Header().Get("Retry-After"); got != "29" {
			t.Errorf("%s: Retry-After %q", path, got)
		}
	}
	refuse(t, h.do(http.MethodPost, "/session", nil, nil), http.StatusTooManyRequests, "rate-limited")
	rec := h.demoCall(http.MethodGet, "/v1/report", sid, "")
	refuse(t, reply{status: rec.Code, body: rec.Body.Bytes()}, http.StatusTooManyRequests, "rate-limited")
	if got := rec.Header().Get("Retry-After"); got != "29" {
		t.Errorf("report: Retry-After %q", got)
	}
	if p := h.plan(sid, h.nonce(sid), "", exampleEnv); p.Mode == "none" {
		t.Errorf("plan = %+v", p)
	}
	// The opt-out takes effect, and the reseal waits for a sweep that finds time.
	sealed, _, _ := h.st.BundleOf(ctx, sid)
	if rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sid, `{"contribute":false}`); rec.Code != http.StatusOK {
		t.Errorf("opt-out = %d %s", rec.Code, rec.Body)
	}
	sweep := func() string {
		h.now = h.now.Add(3 * time.Minute)
		if _, err := h.svc.SweepReseals(ctx); err != nil {
			t.Error(err)
		}
		digest, _, _ := h.st.BundleOf(ctx, sid)
		return digest
	}
	if is, _ := h.st.Contribution(ctx, sid); is || sweep() != sealed {
		t.Errorf("contributes %v, or was resealed", is)
	}
	clock.pass(30 * time.Second)
	if sweep() == sealed {
		t.Error("was not resealed")
	}
	if rec := h.demoCall(http.MethodGet, "/v1/report", sid, ""); rec.Code != http.StatusOK {
		t.Errorf("in the next minute: report = %d %s", rec.Code, rec.Body)
	}
	turn = h.svc.networks.take(t, "192.0.2.0/24")
	clock.pass(20 * time.Second)
	turn.leave()
	if rec := h.demoCall(http.MethodDelete, "/v1/report", sid, ""); rec.Code != http.StatusOK {
		t.Errorf("deletion = %d %s", rec.Code, rec.Body)
	}
}

// stalled is a body that gives some bytes and then waits.
type stalled struct {
	r     io.Reader
	given chan struct{} // closed when all are given
	more  chan struct{}
	once  sync.Once
}

func newStalled(content string) *stalled {
	return &stalled{r: strings.NewReader(content), given: make(chan struct{}), more: make(chan struct{})}
}

func (s *stalled) Read(p []byte) (int, error) {
	if n, err := s.r.Read(p); err == nil {
		return n, nil
	}
	s.once.Do(func() { close(s.given) })
	<-s.more
	return 0, io.EOF
}

// The requests of a network hold so many bytes at once, of bodies that are still being read too
// (contracts-api-r10-1).
func TestRequestsHoldBytes(t *testing.T) {
	const most = 8 * mib
	h := newHarness(t, func(c *Config) {
		c.Origin, c.Env = "visitor", nil
		c.Rates = DefaultRates()
		c.Rates.HeldPerPrefix = most
	})
	if n := DefaultRates().HeldPerPrefix; n != 64*mib {
		t.Errorf("the default is %d", n)
	}
	held := func() int64 {
		h.svc.networks.mu.Lock()
		defer h.svc.networks.mu.Unlock()
		if n := h.svc.networks.m["192.0.2.0/24"]; n != nil {
			return n.held
		}
		return 0
	}
	post := func(addr string, body io.Reader, length int64) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/collect", body)
		req.RemoteAddr, req.ContentLength = addr, length
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		return rec
	}
	type sent struct {
		body *stalled
		rec  chan *httptest.ResponseRecorder
	}
	stall := func(length int64) sent {
		s := sent{newStalled(strings.Repeat("x", 2*mib)), make(chan *httptest.ResponseRecorder, 1)}
		go func() { s.rec <- post("192.0.2.10:1", s.body, length) }()
		return s
	}
	// Three bodies that announce 2 MiB and one byte, and stop.
	var waiting []sent
	for range 3 {
		s := stall(2*mib + 1)
		<-s.body.given
		waiting = append(waiting, s)
	}
	if n := held(); n < 6*mib || n > 6*mib+mib/2 {
		t.Errorf("three bodies of 2 MiB hold %d bytes", n)
	}
	for _, length := range []int64{2*mib + 1, -1} {
		s := stall(length)
		rec := <-s.rec
		refuse(t, reply{status: rec.Code, body: rec.Body.Bytes()}, http.StatusTooManyRequests, "rate-limited")
		if got := rec.Header().Get("Retry-After"); got != "10" {
			t.Errorf("Retry-After %q", got)
		}
	}
	if rec := post("198.51.100.9:1", strings.NewReader(strings.Repeat("x", 4*mib)), 4*mib); rec.Code != http.StatusBadRequest {
		t.Errorf("another network = %d %s", rec.Code, rec.Body)
	}
	// One that waits for its turn holds its bytes.
	turn := h.svc.networks.take(t, "192.0.2.0/24")
	close(waiting[0].body.more)
	h.svc.networks.waitFor(t, "in line", func() bool { return h.svc.networks.waiting("192.0.2.0/24") == 1 })
	if n := held(); n < 6*mib {
		t.Errorf("with one in line, %d bytes", n)
	}
	turn.leave()
	for i, s := range waiting {
		if i > 0 {
			close(s.body.more)
		}
		<-s.rec
	}
	if n := held(); n != 0 {
		t.Errorf("%d bytes are still held", n)
	}

	// A gzip body is refused past 4 MiB, whatever its length is said to be.
	for _, length := range []int64{-1, 10 * mib} {
		var read atomic.Int64
		body := io.TeeReader(strings.NewReader("\x1f\x8b"+strings.Repeat("x", 10*mib)), counter{&read})
		rec := post("198.51.100.9:1", body, length)
		if refuse(t, reply{status: rec.Code, body: rec.Body.Bytes()}, http.StatusRequestEntityTooLarge, "too-large"); read.Load() > 4*mib+1 {
			t.Errorf("%d bytes are read", read.Load())
		}
	}
	// And bodies are read whole, whatever their length is said to be.
	for _, n := range []int{0, 1, 16<<10 - 1, 16 << 10, 16<<10 + 1, 100_000} {
		text := strings.Repeat("y", n)
		for _, length := range []int64{-1, int64(n)} {
			req := httptest.NewRequest(http.MethodPost, "/collect", iotestOneByte{strings.NewReader(text)})
			req.ContentLength = length
			b, err := readWire(req, 50_000, 100_000)
			if err != nil || string(b.wire) != text {
				t.Errorf("%d bytes (%d): %v", n, length, err)
			}
		}
	}
	for _, n := range []int64{100_001, 5 * mib} {
		req := httptest.NewRequest(http.MethodPost, "/collect", strings.NewReader(strings.Repeat("y", int(n))))
		req.ContentLength = -1
		if b, err := readWire(req, 50_000, 100_000); err == nil {
			t.Errorf("%d bytes are read of %d", len(b.wire), n)
		}
	}
}

type counter struct{ n *atomic.Int64 }

func (c counter) Write(p []byte) (int, error) { c.n.Add(int64(len(p))); return len(p), nil }

// iotestOneByte reads few bytes at a time.
type iotestOneByte struct{ r io.Reader }

func (o iotestOneByte) Read(p []byte) (int, error) { return o.r.Read(p[:min(len(p), 7777)]) }

// A network makes so many requests in a minute, on so many connections.
func TestRequestsAndConnections(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin}
		c.Rates = DefaultRates()
		c.Rates.RequestsPerPrefix, c.Rates.ConnsPerPrefix, c.Rates.NewConnsPerPrefix, c.Rates.HeldPerPrefix = 6, 2, 5, 2*requestBytes
	})
	clock := &testClock{t: time.Unix(6010, 0)}
	h.svc.networks.now = clock.now
	for i := range 8 {
		path, want := "/conn", http.StatusNotFound
		if i%2 == 1 {
			path = "/v1/report"
		}
		if i >= 6 {
			want = http.StatusTooManyRequests
		}
		rec := h.from("192.0.2.10:1", http.MethodGet, path, nil)
		if rec.Code != want || (i >= 6) != (rec.Header().Get("Retry-After") == "50") {
			t.Errorf("request %d = %d, Retry-After %q", i, rec.Code, rec.Header().Get("Retry-After"))
		}
	}
	if rec := h.from("198.51.100.9:1", http.MethodGet, "/conn", nil); rec.Code != http.StatusNotFound {
		t.Errorf("another network = %d", rec.Code)
	}
	// A plan is one of them, and past them it is none, without asking the store
	// (server-ingest-api-r12-1). A preflight is not (contracts-api-r11-2).
	st := h.svc.st
	h.svc.st = nil
	refused := func(what string) {
		t.Helper()
		rec := h.from("192.0.2.10:1", http.MethodPost, "/plan", []byte("{}"))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"mode":"none"`) || !strings.Contains(rec.Body.String(), `"rate-limited"`) {
			t.Errorf("%s: a plan = %d %s", what, rec.Code, rec.Body)
		}
		for _, path := range []string{"/plan", "/session", "/v1/report"} {
			if rec := h.from("192.0.2.10:1", http.MethodOptions, path, nil); rec.Code != http.StatusNoContent {
				t.Errorf("%s: a preflight of %s = %d %s", what, path, rec.Code, rec.Body)
			}
		}
	}
	refused("past the requests")
	clock.pass(time.Minute)
	full := &request{all: h.svc.networks, name: "192.0.2.0/24"}
	if err := full.hold(2 * requestBytes); err != nil {
		t.Fatal(err)
	}
	refused("with all bytes held")
	full.end()
	h.svc.st = st
	before := h.svc.networks.m["192.0.2.0/24"].requests
	if rec := h.from("192.0.2.10:1", http.MethodPost, "/plan", []byte("{}")); rec.Code != http.StatusBadRequest {
		t.Errorf("a plan within the limits = %d %s", rec.Code, rec.Body)
	}
	if n := h.svc.networks.m["192.0.2.0/24"]; n.requests != before+1 || n.held != 0 {
		t.Errorf("a plan counts as %d requests and leaves %d bytes held", n.requests-before, n.held)
	}

	a, ok1 := h.svc.AdmitConn("192.0.2.1:1000")
	b, ok2 := h.svc.AdmitConn("192.0.2.2:1000")
	if _, ok := h.svc.AdmitConn("192.0.2.3:1000"); ok || !ok1 || !ok2 {
		t.Errorf("open connections: %v, %v, and then %v", ok1, ok2, ok)
	}
	if done, ok := h.svc.AdmitConn("[2001:db8::1]:1000"); !ok {
		t.Error("another network")
	} else {
		done()
	}
	a()
	if done, ok := h.svc.AdmitConn("192.0.2.1:1001"); !ok {
		t.Error("one closed, and no other is admitted")
	} else {
		done()
	}
	if done, ok := h.svc.AdmitConn("192.0.2.1:1002"); !ok {
		t.Error("the fifth of a minute")
	} else {
		done()
	}
	if _, ok := h.svc.AdmitConn("192.0.2.1:1003"); ok {
		t.Error("the sixth of a minute")
	}
	clock.pass(time.Minute)
	if done, ok := h.svc.AdmitConn("192.0.2.1:1004"); !ok {
		t.Error("the first of the next minute")
	} else {
		done()
	}
	if done, ok := h.svc.AdmitConn("198.51.100.1:1"); !ok {
		t.Error("another network")
	} else {
		done()
	}
	b()
	// No store answers them: one that hangs would hold up the connections of every network.
	st = h.svc.st
	h.svc.st = nil
	if done, ok := h.svc.AdmitConn("203.0.113.1:1"); !ok {
		t.Error("a connection without a store")
	} else {
		done()
	}
	h.svc.st = st
	clock.pass(time.Minute)
	if h.svc.networks.check("x"); len(h.svc.networks.m) != 1 {
		t.Errorf("%d networks are left", len(h.svc.networks.m))
	}
}

// stallingBlobs holds reads of one blob until released, and counts those under way.
type stallingBlobs struct {
	store.Blobs
	mu              sync.Mutex
	digest          string
	started         chan struct{}
	release         chan struct{}
	now, most, done int
}

func (b *stallingBlobs) Get(ctx context.Context, digest string) ([]byte, error) {
	b.mu.Lock()
	hold := digest == b.digest
	if hold {
		b.now++
		b.most = max(b.most, b.now)
	}
	b.mu.Unlock()
	if hold {
		select {
		case b.started <- struct{}{}:
		default:
		}
		<-b.release
		b.mu.Lock()
		b.now--
		b.done++
		b.mu.Unlock()
	}
	return b.Blobs.Get(ctx, digest)
}

func stallingHarness(t *testing.T) (*harness, *stallingBlobs) {
	b := &stallingBlobs{started: make(chan struct{}, 1), release: make(chan struct{})}
	h := newHarnessOver(t, func(c *Config) { c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin} },
		func(mem *store.MemoryBlobs, _ func() time.Time) store.Blobs { b.Blobs = mem; return b })
	return h, b
}

// getReport asks for a report until ctx is done.
func (h *harness) getReport(ctx context.Context, sid, addr string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "/v1/report", nil).WithContext(ctx)
	req.RemoteAddr = addr
	req.Header.Set("Cookie", "nunchi_sid="+h.tokens[sid])
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return rec
}

// Reports that are asked for and given up start no more than one of them at a time
// (server-ingest-api-r10-1).
func TestAbortedReportsDoNotPileUp(t *testing.T) {
	h, b := stallingHarness(t)
	sid := h.visitBrowser(1)
	b.digest, _, _ = h.st.BundleOf(context.Background(), sid)
	var wg sync.WaitGroup
	for range 30 {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Millisecond)
		wg.Go(func() { defer cancel(); h.getReport(ctx, sid, "192.0.2.10:1") })
		<-ctx.Done()
	}
	close(b.release)
	wg.Wait()
	if b.most != 1 || b.done > 3 {
		t.Errorf("%d manifests at once, %d in all", b.most, b.done)
	}
	if rec := h.getReport(context.Background(), sid, "192.0.2.10:1"); rec.Code != http.StatusOK {
		t.Errorf("then = %d %s", rec.Code, rec.Body)
	}
}

// The view of a session that is deleted while it is built is not kept, also when its request was
// given up (server-ingest-api-r10-2).
func TestNoViewOfADeletedSession(t *testing.T) {
	for _, gives := range []string{"up", "nothing up"} {
		h, b := stallingHarness(t)
		sid := h.visitBrowser(1)
		f, ok := fileEntry(h.manifest(sid), "client/payloads/"+uuid(1)+".json") // the last thing read
		if !ok {
			t.Fatal("no payload")
		}
		b.digest = f.SHA256
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); h.getReport(ctx, sid, "198.51.100.9:1") }()
		<-b.started
		if gives == "up" {
			cancel()
		}
		if rec := h.demoCall(http.MethodDelete, "/v1/report", sid, ""); rec.Code != http.StatusOK {
			t.Fatalf("DELETE = %d %s", rec.Code, rec.Body)
		}
		close(b.release)
		<-done
		if v := &h.svc.views; len(v.views) != 0 || v.used != 0 {
			t.Errorf("gives %s: views %v of %d bytes", gives, v.views, v.used)
		}
		cancel()
	}
}

// The strings of a payload that are no measurements are short, and those that are, are not
// bounded (round 10, decision 4).
func TestStringsAreShort(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	digest := store.Digest([]byte("blob"))
	doc := func(n int, change func(doc map[string]any)) []byte {
		t.Helper()
		body := payload(sess.SID, h.nonce(sess.SID), payloadOpts{payloadID: uuid(n), signals: []string{"env.screen"},
			blobs: []map[string]any{{"ref": digest, "sha256": digest, "mediaType": "a/b", "bytes": 4, "encoding": "base64", "data": "YmxvYg=="}}})
		var v map[string]any
		if err := json.Unmarshal(body, &v); err != nil {
			t.Fatal(err)
		}
		change(v)
		out, _ := json.Marshal(v)
		return out
	}
	set := func(v string, path ...any) func(map[string]any) {
		return func(doc map[string]any) {
			var at any = doc
			for _, p := range path[:len(path)-1] {
				switch p := p.(type) {
				case string:
					at = at.(map[string]any)[p]
				case int:
					at = at.([]any)[p]
				}
			}
			at.(map[string]any)[path[len(path)-1].(string)] = v
		}
	}
	if DefaultLimits().MaxString != 256 {
		t.Error("the default is not 256")
	}
	fits, long := strings.Repeat("x", 256), strings.Repeat("x", 257)
	for i, change := range []func(string) func(map[string]any){
		func(v string) func(map[string]any) { return set(v, "sdk", "version") },
		func(v string) func(map[string]any) { return set(v, "sdk", "buildHash") },
		func(v string) func(map[string]any) { return set(v, "blobs", 0, "mediaType") },
		func(v string) func(map[string]any) { return set("env."+v[4:], "signals", 0, "id") },
		func(v string) func(map[string]any) {
			return func(doc map[string]any) { doc["grantedPermissions"] = []any{"a", v} }
		},
		func(v string) func(map[string]any) {
			return func(doc map[string]any) { doc["skipped"] = []any{map[string]any{"id": v, "reason": "consent"}} }
		},
	} {
		if r := h.do(http.MethodPost, "/collect", doc(2*i+1, change(fits)), nil); r.status != http.StatusOK {
			t.Errorf("string %d of 256 bytes = %d %s", i, r.status, r.body)
		}
		refuse(t, h.do(http.MethodPost, "/collect", doc(2*i+2, change(long)), nil), http.StatusRequestEntityTooLarge, "too-large")
	}
	path := "/" + strings.Repeat("%ED%95%9C", 333) + "/a" // location.pathname of a Korean page
	if len(path) != 3000 {
		t.Fatalf("the path has %d bytes", len(path))
	}
	addressed := doc(39, func(doc map[string]any) {
		doc["page"] = map[string]any{"origin": "https://" + strings.Repeat("label.", 40) + "example.test", "path": path}
	})
	if r := h.do(http.MethodPost, "/collect", addressed, nil); r.status != http.StatusOK {
		t.Errorf("a long path = %d %s", r.status, r.body)
	}
	// It is in the payload as it was stored, and nothing else copies it.
	segs, err := h.st.Segments(context.Background(), sess.SID)
	if err != nil {
		t.Fatal(err)
	}
	last := segs[len(segs)-1]
	stored, _ := h.st.Blobs().Get(context.Background(), last.Payload)
	notes, _ := h.st.SessionNotes(context.Background(), sess.SID)
	state, _, _ := h.st.Collected(context.Background(), sess.SID)
	copies, _ := json.Marshal([]any{last, h.manifest(sess.SID), notes, state})
	if !strings.Contains(string(stored), path) || strings.Contains(string(copies), path[:20]) {
		t.Errorf("the stored payload %.300s, the records %.300s", stored, copies)
	}
	measured := doc(40, func(doc map[string]any) {
		sig := doc["signals"].([]any)[0].(map[string]any)
		sig["raw"], sig["rawRuns"] = map[string]any{"a": long}, []any{long}
		sig["ok"], sig["err"] = false, map[string]any{"name": long, "message": long}
	})
	if r := h.do(http.MethodPost, "/collect", measured, nil); r.status != http.StatusOK {
		t.Errorf("long measurements = %d %s", r.status, r.body)
	}
}

// failingLists fails to read lists of keys with an ending.
type failingLists struct {
	store.Backend
	ending atomic.Value // string
}

func (b *failingLists) List(ctx context.Context, key string) ([][]byte, error) {
	if e, _ := b.ending.Load().(string); e != "" && strings.HasSuffix(key, e) {
		return nil, errors.New("test: not read")
	}
	return b.Backend.List(ctx, key)
}

// A plan reads little of its session, whatever the client stored.
func TestPlanReadsLittle(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, nil)
	b := &failingLists{Backend: store.NewMemoryBackend(func() time.Time { return h.now })}
	h.over(b)
	h.openConn(0x0a0a)
	sess := h.session()
	var records []map[string]any
	for i := range 500 {
		records = append(records, record(fmt.Sprintf("madeup.signal-%d", i), map[string]any{}))
	}
	if status, _, raw := h.collect(payloadWith(sess.SID, sess.Nonce, uuid(1), append(records, browserRecords()...)), nil); status != http.StatusOK {
		t.Fatalf("payload = %d %s", status, raw)
	}
	state, _, err := h.st.Collected(ctx, sess.SID)
	if err != nil || len(state.Signals) != len(browserRecords()) {
		t.Errorf("%d states of %d known signals, %v", len(state.Signals), len(browserRecords()), err)
	}
	if n := h.manifest(sess.SID).Collectors; len(n) < 500 {
		t.Errorf("the manifest names %d collectors", len(n)) // the evidence of the others is kept
	}
	b.ending.Store(":segments")
	if p := h.plan(sess.SID, h.nonce(sess.SID), "", exampleEnv); p.Mode != "full" && p.Mode != "delta" {
		t.Errorf("plan = %+v", p)
	}
	for note, full := range map[string]bool{
		`{"payloads":1,"bytes":9,"full":true}`: false, `{"payloads":1,"bytes":9,"full":false}`: true,
		`{"payloads":64,"bytes":9,"full":true}`: true, `{"payloads":1,"bytes":16777216,"full":true}`: true, "": true,
	} {
		_ = h.st.SetSessionNotes(ctx, sess.SID, map[string]string{noteRoomUsed: note})
		if got, err := h.svc.needsFullRun(ctx, sess.SID); err != nil || got != full {
			t.Errorf("with the note %q: a full run %v, %v", note, got, err)
		}
	}
}

// An upload holds its bytes while it is read, as a payload does.
func TestUploadsHoldBytes(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Rates = DefaultRates()
		c.Rates.HeldPerPrefix = 2 * mib
	})
	h.openConn(0x0a0a)
	sess := h.session()
	for size, want := range map[int]int{mib: http.StatusCreated, 3 * mib: http.StatusTooManyRequests} {
		content := []byte(strings.Repeat("u", size))
		r := h.do(http.MethodPut, "/blobs/"+store.Digest(content), content, h.cookie(sess.SID))
		if r.status != want {
			t.Errorf("an upload of %d bytes = %d %s", size, r.status, r.body)
		}
		if ok, _ := h.st.Blobs().Has(context.Background(), store.Digest(content)); ok != (want == http.StatusCreated) {
			t.Errorf("an upload of %d bytes is stored: %v", size, ok)
		}
	}
}

// What the server keeps in memory of a payload costs its network's storage budget more than what
// it keeps in files.
func TestRecordsCostMore(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	cost := func(n, signals int) int64 {
		var records []map[string]any
		for i := range signals {
			records = append(records, record(fmt.Sprintf("madeup.signal-%d", i), map[string]any{}))
		}
		_, pp, err := func() (any, *preparedPayload, error) {
			p, stored, err := h.svc.decodePayload(payloadWith(sess.SID, sess.Nonce, uuid(n), records))
			if err != nil {
				t.Fatal(err)
			}
			pp, err := h.svc.preparePayload(context.Background(), p, stored, h.now)
			return nil, pp, err
		}()
		if err != nil {
			t.Fatal(err)
		}
		return pp.size - int64(len(pp.doc)+len(pp.lines))
	}
	one, many := cost(1, 1), cost(2, 500)
	if one < 16*2048 || one > 16*4096 || many-one < 16*499*20 {
		t.Errorf("the record of one signal costs %d, of 500 %d", one, many)
	}
}

func TestBoundedCache(t *testing.T) {
	c := &boundedCache[int]{max: 100}
	for i := range 10 {
		c.put(fmt.Sprint(i), i, 30)
	}
	c.put("9", 99, 30)   // kept already
	c.put("big", 1, 101) // never
	var kept []string
	for i := range 10 {
		if v, ok := c.get(fmt.Sprint(i)); ok && v == i {
			kept = append(kept, fmt.Sprint(i))
		}
	}
	if !slices.Equal(kept, []string{"7", "8", "9"}) || c.used != 90 || len(c.m) != 3 || len(c.order) != 3 {
		t.Errorf("kept %v, %d bytes, %d entries", kept, c.used, len(c.m))
	}
}

// A view that no one waits for any more is not kept.
func TestViewsOfNoOneAreNotKept(t *testing.T) {
	h := demoHarness(t)
	sid := h.visitBrowser(1)
	ctx, cancel := context.WithCancel(context.Background())
	v, err := cachedView(ctx, h.svc, "x", sid, "1", func(context.Context) (testView, error) { cancel(); return 2048, nil })
	if !errors.Is(err, context.Canceled) || v != 0 || len(h.svc.views.views[sid]) != 0 {
		t.Errorf("%v, %v, kept %v", v, err, h.svc.views.views[sid])
	}
}

// The captures of a network's connections are stored up to so many bytes an hour, and what is not
// is counted (server-ingest-api-r11-1).
func TestCapturesOfANetworkAreBounded(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, func(c *Config) {
		c.Rates = DefaultRates()
		c.Rates.CapturedPerPrefix = 1000
	})
	if r := DefaultRates(); r.ConnsPerPrefix != 1536 || r.NewConnsPerPrefix != 2400 || r.CapturedPerPrefix != 256*mib {
		t.Errorf("the defaults are %d, %d and %d", r.ConnsPerPrefix, r.NewConnsPerPrefix, r.CapturedPerPrefix)
	}
	id := h.openConn(0x0a0a)
	for i, want := range []bool{true, true, false, false} {
		if got := h.svc.AdmitCapture(ctx, id, "192.0.2.10:51000", 500); got != want {
			t.Errorf("capture %d is stored: %v", i, got)
		}
	}
	if !h.svc.AdmitCapture(ctx, id, "198.51.100.9:1", 500) {
		t.Error("another network")
	}
	if rec, _, err := h.st.ConnRecord(ctx, id); err != nil || rec.Dropped != 2 {
		t.Errorf("%d dropped, %v", rec.Dropped, err)
	}
	// Without an answer of the store they are stored.
	h.over(&failingIncr{Backend: store.NewMemoryBackend(nil)})
	if !h.svc.AdmitCapture(ctx, id, "192.0.2.10:51000", 500) {
		t.Error("a capture is lost with the store")
	}
}

// failingIncr waits for the context of a count to end.
type failingIncr struct{ store.Backend }

func (b *failingIncr) IncrBy(ctx context.Context, _ string, _ int64, _ time.Duration) (int64, error) {
	<-ctx.Done()
	return 0, ctx.Err()
}
