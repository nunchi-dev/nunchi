package ingest

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Regression tests for the fourth review round of the ingest unit: what uploads and POST
// /session make the server store and keep, and a seal that a declared blob blocked.

// strictBackend refuses every operation of a cancelled context, as go-redis does.
type strictBackend struct{ store.Backend }

func (b strictBackend) Get(ctx context.Context, key string) ([]byte, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	return b.Backend.Get(ctx, key)
}

func (b strictBackend) AddMembers(ctx context.Context, key string, ttl time.Duration, members ...string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return b.Backend.AddMembers(ctx, key, ttl, members...)
}

// leavingBlobs calls leave when an uploaded body was read, stored or refused.
type leavingBlobs struct {
	store.Blobs
	leave func()
}

func (b *leavingBlobs) PutStream(ctx context.Context, want string, r io.Reader, max int64) (int64, error) {
	n, err := b.Blobs.PutStream(ctx, want, r, max)
	if b.leave != nil {
		b.leave()
	}
	return n, err
}

// A client that leaves once its upload's body is here changes nothing: the blob is received, or
// rejected, and the bundle says so (server-ingest-api-r4-2).
func TestUploadSurvivesTheClient(t *testing.T) {
	var lb *leavingBlobs
	h := newHarnessOver(t, nil, func(mem *store.MemoryBlobs, _ func() time.Time) store.Blobs {
		lb = &leavingBlobs{Blobs: mem}
		return lb
	})
	clock := func() time.Time { return h.now }
	h.st = store.New(strictBackend{store.NewMemoryBackend(clock)}, lb, store.Options{Now: clock})
	var err error
	if h.svc, err = New(h.svc.cfg, h.st); err != nil {
		t.Fatal(err)
	}
	h.mux = http.NewServeMux()
	h.svc.Register(h.mux)

	h.openConn(0x0a0a)
	sess := h.session()
	good, bad := []byte("uploaded in full"), []byte("refused")
	if _, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{uploadRef(good, "image/png"), uploadRef(bad, "image/png")}}), nil); stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	// The good one last: the refused one's reseal would heal it.
	for _, up := range []struct{ digest, body string }{{store.Digest(bad), "wrong"}, {store.Digest(good), string(good)}} {
		ctx, cancel := context.WithCancel(store.WithConnID(context.Background(), h.connID))
		lb.leave = cancel
		req := httptest.NewRequest(http.MethodPut, "/blobs/"+up.digest, strings.NewReader(up.body)).WithContext(ctx)
		req.RemoteAddr = "192.0.2.10:51000"
		req.Header.Set("Cookie", h.cookie(sess.SID)["Cookie"])
		h.mux.ServeHTTP(httptest.NewRecorder(), req)
		lb.leave = nil
	}
	h.now = h.now.Add(UploadWindow) // past the window nothing is healed any more
	h.sealPending()
	m := h.manifest(sess.SID)
	if got := missing(m); !slices.Equal(got, []string{store.Digest(bad) + ":rejected"}) || !slices.Equal(blobFiles(m), []string{store.Digest(good)}) {
		t.Errorf("missing %v, files %v", got, blobFiles(m))
	}
}

// Refused uploads of blobs that no payload declares leave no mark: a client may send any number
// of them, and every upload and seal reads the marks (server-ingest-api-r4-3).
func TestUndeclaredRefusalsLeaveNoMark(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	cookie := h.cookie(sess.SID)
	blob := []byte("declared later")
	for i := range 20 {
		digest := store.Digest([]byte(fmt.Sprint("undeclared", i)))
		if i == 0 {
			digest = store.Digest(blob)
		}
		if r := h.do(http.MethodPut, "/blobs/"+digest, []byte("other bytes"), cookie); r.status != http.StatusBadRequest {
			t.Fatalf("upload = %d %s", r.status, r.body)
		}
	}
	if _, rejected, err := h.st.BlobOutcomes(ctx, sess.SID); err != nil || len(rejected) != 0 {
		t.Errorf("%d marks, %v", len(rejected), err)
	}
	if _, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{uploadRef(blob, "image/png")}}), nil); stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	// A mark is charged to the network's storage budget, once, on top of each upload's length.
	notes, _ := h.st.SessionNotes(ctx, sess.SID)
	spent := func() int64 {
		n, _ := h.st.Used(ctx, "stored-prefix", notes[notePrefix], h.svc.cfg.Rates.StoredWindow)
		return n
	}
	h.do(http.MethodPut, "/blobs/"+store.Digest(blob), []byte("other bytes"), cookie)
	before := spent()
	for range 2 {
		h.do(http.MethodPut, "/blobs/"+store.Digest(blob), []byte("other bytes"), cookie)
	}
	if n := spent() - before; n != 2*int64(len("other bytes")) {
		t.Errorf("two repeated refusals cost %d bytes", n)
	}
	if _, rejected, err := h.st.BlobOutcomes(ctx, sess.SID); err != nil || len(rejected) != 1 {
		t.Errorf("the declared blob: %d marks, %v", len(rejected), err)
	}
}

// An upload that names another session than the cookie's, and proves it with a nonce, is filed
// there (server-ingest-api-r4-6). Without a proof it is the cookie's session's.
func TestUploadNamesItsSession(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	a := h.session()
	blob := []byte("declared by session a")
	if _, stored, raw := h.collect(payload(a.SID, a.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{uploadRef(blob, "image/png")}}), nil); stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	b := h.session() // another tab's, whose cookie the browser holds now
	upload := func(nonce string) reply {
		hdr := h.cookie(b.SID)
		hdr["Nunchi-Sid"], hdr["Nunchi-Nonce"] = a.SID, nonce
		return h.do(http.MethodPut, "/blobs/"+store.Digest(blob), blob, hdr)
	}
	if r := upload("n_0000000000000000000000000000000f"); r.status != http.StatusCreated {
		t.Fatalf("with an unknown nonce = %d %s", r.status, r.body)
	}
	h.sealPending()
	h.now = h.now.Add(time.Minute)
	if r := upload(a.Nonce); r.status != http.StatusOK {
		t.Fatalf("with the payload's nonce = %d %s", r.status, r.body)
	}
	h.sealPending()
	if got := blobFiles(h.manifest(a.SID)); !slices.Equal(got, []string{store.Digest(blob)}) {
		t.Errorf("session a's blobs = %v", got)
	}
}

// A declared upload without a media type, which the schemas allow, does not stop its session's
// seals (server-ingest-api-r4-7).
func TestEmptyMediaTypeSeals(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	if _, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{uploadRef([]byte("of unknown type"), "")}}), nil); stored.Status != "stored" || stored.Segment != 1 {
		t.Fatalf("payload = %s", raw)
	}
	if m := h.manifest(sess.SID); len(m.Segments) != 1 || len(m.MissingBlobs) != 1 {
		t.Errorf("%d segments, missing %v", len(m.Segments), missing(m))
	}
}

// Resuming a session on one new connection after another reseals it once at once and then by the
// sweep, once a minute. Once its network has spent its storage budget, nothing is resealed until
// the budget's next window, nor can a visitor opt in, while opting out always works
// (server-ingest-api-4).
func TestResumesSpendTheStorageBudget(t *testing.T) {
	ctx := context.Background()
	var cb *writeCountingBlobs
	h := newHarnessOver(t, func(c *Config) {
		c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin}
		c.Rates = DefaultRates()
	}, func(mem *store.MemoryBlobs, _ func() time.Time) store.Blobs {
		cb = &writeCountingBlobs{Blobs: mem}
		return cb
	})
	h.openConn(0x0a0a)
	sess := h.session()
	resume := func(n int) {
		t.Helper()
		for range n {
			h.openConn(0x0a0a)
			if again := h.sessionAfter(sess.SID, ""); again.SID != sess.SID {
				t.Fatalf("resumed as %s", again.SID)
			}
		}
	}
	manifests := cb.manifests
	resume(20)
	if n := cb.manifests - manifests; n != 0 {
		t.Errorf("20 resumes in the minute of the session's start sealed %d bundles", n)
	}
	h.sealPending()
	if n := cb.manifests - manifests; n != 1 || len(h.connIDs(sess.SID)) != 21 {
		t.Errorf("the sweep sealed %d bundles of %d connections", n, len(h.connIDs(sess.SID)))
	}

	// The budget is spent: POST /session still answers, and stores no bundle, and neither does the
	// sweep for what was filed before.
	resume(2)
	notes, _ := h.st.SessionNotes(ctx, sess.SID)
	used, _ := h.st.Used(ctx, "stored-prefix", notes[notePrefix], h.svc.cfg.Rates.StoredWindow)
	h.svc.cfg.Rates.StoredPerPrefix = used
	manifests = cb.manifests
	for range 3 {
		h.now = h.now.Add(time.Minute)
		resume(5)
		h.sealPending()
	}
	if n := cb.manifests - manifests; n != 0 {
		t.Errorf("%d bundles were sealed past the budget", n)
	}
	rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sess.SID, `{"contribute":true}`)
	if after, err := strconv.Atoi(rec.Header().Get("Retry-After")); rec.Code != http.StatusTooManyRequests || err != nil || after < 1 || after > 3600 {
		t.Errorf("an opt-in past the budget = %d, Retry-After %q", rec.Code, rec.Header().Get("Retry-After"))
	}
	if c, _ := h.st.Contribution(ctx, sess.SID); c {
		t.Error("the refused opt-in took effect")
	}
	if rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sess.SID, `{"contribute":false}`); rec.Code != http.StatusOK {
		t.Errorf("an opt-out past the budget = %d %s", rec.Code, rec.Body)
	}

	// In the next window the evidence that waited is sealed.
	h.now = h.now.Truncate(time.Hour).Add(time.Hour + time.Minute)
	if over, _ := h.svc.visitOver(ctx, sess.SID); !over {
		t.Fatal("the test's clock stayed within the visit")
	}
	h.sealPending()
	if f, _ := fileEntry(h.manifest(sess.SID), "network/connections.jsonl"); f.Path == "" {
		t.Fatal("no connections in the bundle")
	} else if data, err := h.st.Blobs().Get(ctx, f.SHA256); err != nil || strings.Count(string(data), "\n") != 38 {
		t.Errorf("the bundle lists %d connections, want all 38: %v", strings.Count(string(data), "\n"), err)
	}
}

// network/dropped.json counts, by kind, what the budgets of the session, of its nonces and of
// its connections refused, and nothing that came for a closed nonce: bundles name those, so
// whoever holds one could otherwise take a verdict away (W5's R11 and R25).
func TestDroppedFileCountsBudgetsOnly(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, nil)
	conn := h.openConn(0x0a0a)
	sess := h.session()
	obs := func(kind string, size int) store.Observation {
		return store.Observation{Kind: kind, Data: []byte(`{"pad":"` + strings.Repeat("p", size) + `"}`)}
	}
	dropped := func(want string) {
		t.Helper()
		if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
			t.Fatal(err)
		}
		got := ""
		if f, ok := fileEntry(h.manifest(sess.SID), DroppedPath); ok {
			data, err := h.st.Blobs().Get(ctx, f.SHA256)
			if err != nil {
				t.Fatal(err)
			}
			got = strings.TrimSpace(string(data))
		}
		if got != want {
			t.Errorf("%s = %s, want %s", DroppedPath, got, want)
		}
	}
	// A closed nonce: its payload came.
	if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1)}), nil); status != http.StatusOK {
		t.Fatalf("payload = %d %s", status, raw)
	}
	h.now = h.now.Add(time.Second)
	for _, size := range []int{1, store.MaxObservationBytes} {
		if err := h.st.ObserveNonce(ctx, sess.Nonce, obs("dns", size)); !errors.Is(err, store.ErrNonceClosed) {
			t.Fatalf("a closed nonce took an observation: %v", err)
		}
	}
	dropped("")
	// An open nonce, and a connection.
	if err := h.st.ObserveNonce(ctx, h.nonce(sess.SID), obs("css-probes", store.MaxObservationBytes)); !errors.Is(err, store.ErrNonceFull) {
		t.Fatalf("an oversized observation: %v", err)
	}
	for _, kind := range []string{"dns", "rtt", "dns"} {
		if err := h.st.ObserveConn(ctx, conn, obs(kind, store.MaxObservationBytes)); !errors.Is(err, store.ErrConnFull) {
			t.Fatalf("an oversized observation of a connection: %v", err)
		}
	}
	dropped(`{"observations":{"css-probes":1,"dns":2,"rtt":1}}`)
}

// A skip in a worker says nothing about the window: the signal stays due, and the report does not
// give the worker's reason (docs/specs/collect-payload.md, "skipped").
func TestWorkerSkipsAreNotTheWindows(t *testing.T) {
	h := demoHarness(t)
	h.openConn(0x0a0a)
	sess := h.session()
	first := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
	worker := map[string]string{"id": "env.screen", "reason": "unsupported", "ctx": "worker"}
	window := map[string]string{"id": "env.intl", "reason": "unsupported"}
	_, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), planID: first.PlanID, signals: []string{"env.navigator"}, skipped: []map[string]string{worker, window}}), nil)
	if stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	next := h.plan(sess.SID, stored.Nonce, first.PlanID, exampleEnv)
	if !slices.Contains(next.Collect, "env.screen") || slices.Contains(next.Collect, "env.intl") {
		t.Errorf("the next plan asks for %v", next.Collect)
	}
	digest, _, _ := h.st.BundleOf(context.Background(), sess.SID)
	ev, err := h.svc.evidence(context.Background(), h.manifest(sess.SID))
	if err != nil || digest == "" {
		t.Fatal(digest, err)
	}
	if _, has := ev.skipped["env.screen"]; has || ev.skipped["env.intl"] != "unsupported" {
		t.Errorf("skip reasons %v", ev.skipped)
	}
}

// A heartbeat records a visit whose signals are all fresh, so one that carries signals is
// refused, and keeps its nonce (docs/specs/collect-payload.md, "mode").
func TestHeartbeatCarriesNoSignals(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	heartbeat := payloadOpts{payloadID: uuid(1), mode: "heartbeat", signals: []string{"env.navigator"}}
	if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, heartbeat), nil); status != http.StatusBadRequest || !strings.Contains(string(raw), "invalid-payload") {
		t.Errorf("a heartbeat with signals = %d %s", status, raw)
	}
	heartbeat.signals = nil
	if _, stored, raw := h.collect(payload(sess.SID, sess.Nonce, heartbeat), nil); stored.Status != "stored" {
		t.Errorf("a heartbeat = %s", raw)
	}
}
