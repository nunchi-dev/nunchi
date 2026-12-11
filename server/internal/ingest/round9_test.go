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

// One network does the worst of the reviews as fast as it may, to a server of two CPUs, and
// another one's pages go on as if it were not there (the server-ingest-api-r7-2 and
// contracts-api-r8-1 family). Nor does it take the memory of the server.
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

	// What costs before a body is parsed: a 16 MiB body of names that are no strings, which names
	// no nonce; and bodies that never end, and hold what their network may.
	bodies = append(bodies, gzipped(t, "{", strings.Repeat("\"\x01\"", 16*mib/3), "}"))
	var stalls []*stalled
	var holding sync.WaitGroup
	for range 2 {
		body := newStalled(strings.Repeat("x", 15*mib))
		stalls = append(stalls, body)
		holding.Go(func() {
			req := httptest.NewRequest(http.MethodPost, "/collect", body)
			req.RemoteAddr, req.ContentLength = "192.0.2.10:1", 16*mib
			h.mux.ServeHTTP(httptest.NewRecorder(), req)
		})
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
		wg.Go(func() { // reports that are given up
			for {
				select {
				case <-stop:
					return
				default:
				}
				ctx, cancel := context.WithTimeout(context.Background(), 3*time.Millisecond)
				h.getReport(ctx, sid, "192.0.2.10:1")
				cancel()
			}
		})
	}
	var heap uint64 // the most
	wg.Go(func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
			}
			var m runtime.MemStats
			runtime.ReadMemStats(&m)
			heap = max(heap, m.HeapAlloc)
		}
	})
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
	for _, body := range stalls {
		close(body.more)
	}
	wg.Wait()
	holding.Wait()
	t.Logf("another network sent %d bodies, %d of them refused by a rate; a plan took at most %v and a payload %v; %d MiB of heap", sent.Load(), limited.Load(), plan, collect, heap>>20)
	slack := time.Duration(1)
	if raceDetector {
		// What made the bodies may have taken the network's time for the minute then, so that the
		// attack is refused. This is also run without the detector.
		slack = 8
	} else if parsed.Load() < 5 {
		t.Errorf("the attack is none: %d bodies were parsed", parsed.Load())
	}
	if plan > slack*200*time.Millisecond || collect > slack*2*time.Second {
		t.Errorf("a plan took %v and a payload %v", plan, collect)
	}
	if heap > 1536*mib {
		t.Errorf("the heap took %d MiB", heap>>20)
	}
}

// The worst shapes of the reviews get the answers that any other gets. (How long they take only
// their own network knows: TestOneNetworkDoesNotHoldUpAnother.)
func TestWorstShapes(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.Rates = Rates{Window: time.Minute} })
	h.openConn(0x0a0a)
	sess := h.session()
	post := func(body []byte) reply { return h.do(http.MethodPost, "/collect", body, nil) }
	for i, raw := range []struct{ id, text string }{
		{"env.navigator", manyNames(1000, 8<<10)}, {"env.navigator", manyNames(50_000, 150)}, {"render.fonts", quadraticFonts()},
	} {
		if r := post(withRaw(sess, h.nonce(sess.SID), i, raw.id, raw.text)); r.status != http.StatusOK {
			t.Errorf("shape %d = %d %.300s", i, r.status, r.body)
		}
	}
	if rec := h.demoCall(http.MethodGet, "/v1/report", sess.SID, ""); rec.Code != http.StatusOK {
		t.Errorf("report = %d %s", rec.Code, rec.Body)
	}
	// What the schema library would compare with each other is refused before it.
	body := withRaw(sess, h.nonce(sess.SID), 9, "env.navigator", "{}")
	for _, grants := range []string{collidingArrays(), `["x",7]`} {
		r := post(withMember(body, `"grantedPermissions":`+grants))
		refuse(t, r, http.StatusBadRequest, "invalid-payload")
		if !strings.Contains(string(r.body), "is not a string") {
			t.Errorf("grantedPermissions: %s", r.body)
		}
	}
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
