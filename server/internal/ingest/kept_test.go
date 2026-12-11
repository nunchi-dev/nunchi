package ingest

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// keptHarness is a server whose networks keep little, with a client of any address.
func keptHarness(t *testing.T, kept int64) (h *harness, start func(remote string, observations int) string, choose func(sid string, contribute bool) *httptest.ResponseRecorder) {
	t.Helper()
	h = newHarness(t, func(c *Config) {
		c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin}
		c.Rates = DefaultRates()
		c.Rates.KeptPerPrefix = kept
	})
	start = func(remote string, observations int) string {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/session", nil)
		req.RemoteAddr = remote
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		var s SessionResponse
		reply{status: rec.Code, body: rec.Body.Bytes()}.decode(t, &s)
		for _, c := range rec.Result().Cookies() {
			if c.Name == "nunchi_sid" {
				h.tokens[s.SID] = c.Value
			}
		}
		for range observations {
			if err := h.st.ObserveNonce(context.Background(), s.Nonce, probeObservation("dns", 1)); err != nil {
				t.Fatal(err)
			}
		}
		return s.SID
	}
	choose = func(sid string, contribute bool) *httptest.ResponseRecorder {
		return h.demoCall(http.MethodPut, "/v1/report/contribution", sid, fmt.Sprintf(`{"contribute":%v}`, contribute))
	}
	return h, start, choose
}

// leastHeld is what a session holds that has done nothing yet.
const leastHeld = sessionBytes + nonceBytes

// What the sessions that a network contributes have in the store stays in its memory for a month, so
// that is bounded by itself: past its share an opt-in is refused, and changes nothing.
func TestWhatANetworkContributesIsBounded(t *testing.T) {
	ctx := context.Background()
	h, start, choose := keptHarness(t, 2*leastHeld+5*observationBytes)
	first := start("192.0.2.77:1", 3)
	if rec := choose(first, true); rec.Code != http.StatusOK {
		t.Fatalf("the first opt-in = %d %s", rec.Code, rec.Body)
	}
	// A choice that goes back and forth counts once.
	for _, contribute := range []bool{false, true, true} {
		if rec := choose(first, contribute); rec.Code != http.StatusOK {
			t.Fatalf("contribute %v = %d %s", contribute, rec.Code, rec.Body)
		}
	}
	second := start("192.0.2.200:1", 3)
	before, _, _ := h.st.RetainUntil(ctx, second)
	notes, _ := h.st.SessionNotes(ctx, second)
	rec := choose(second, true)
	if rec.Code != http.StatusTooManyRequests || !strings.Contains(rec.Body.String(), "rate-limited") || len(rec.Result().Cookies()) != 0 {
		t.Errorf("an opt-in past the share = %d %s, cookies %v", rec.Code, rec.Body, rec.Result().Cookies())
	}
	if after, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || after <= 0 || after > 30*24*3600 {
		t.Errorf("Retry-After %q", rec.Header().Get("Retry-After"))
	}
	if is, _ := h.st.Contribution(ctx, second); is {
		t.Error("the session contributes")
	}
	if until, _, _ := h.st.RetainUntil(ctx, second); !until.Equal(before) {
		t.Errorf("the session is kept until %v, not %v", until, before)
	}
	if now, _ := h.st.SessionNotes(ctx, second); now[noteKept] != "" || len(now) > len(notes)+1 {
		t.Errorf("the session's notes are %v", now)
	}
	// The refusal took nothing of the share: what is left of it is there.
	if rec := choose(start("192.0.2.5:1", 2), true); rec.Code != http.StatusOK {
		t.Errorf("an opt-in within the share = %d %s", rec.Code, rec.Body)
	}
	if rec := choose(start("192.0.2.5:1", 0), true); rec.Code != http.StatusTooManyRequests {
		t.Errorf("an opt-in past it = %d", rec.Code)
	}
	// Another network has its own, and this one again when the month is over.
	if rec := choose(start("198.51.100.9:1", 5), true); rec.Code != http.StatusOK {
		t.Errorf("another network = %d %s", rec.Code, rec.Body)
	}
	h.now = h.now.Add(30 * 24 * time.Hour)
	if rec := choose(start("192.0.2.77:1", 5), true); rec.Code != http.StatusOK {
		t.Errorf("a month later = %d %s", rec.Code, rec.Body)
	}
}

// What comes after the opt-in counts as well: the visitor may choose before the probes have
// recorded anything.
func TestWhatComesAfterAnOptInCounts(t *testing.T) {
	ctx := context.Background()
	h, start, choose := keptHarness(t, leastHeld+4*observationBytes)
	sid := start("192.0.2.77:1", 1)
	if rec := choose(sid, true); rec.Code != http.StatusOK {
		t.Fatalf("opt-in = %d %s", rec.Code, rec.Body)
	}
	stored := 0
	nonce := h.nonce(sid)
	for range 6 {
		switch err := h.st.ObserveNonce(ctx, nonce, probeObservation("dns", 1)); {
		case err == nil:
			stored++
		case !errors.Is(err, store.ErrSessionFull):
			t.Fatal(err)
		}
	}
	if stored != 3 {
		t.Errorf("%d observations are stored after the opt-in, want 3", stored)
	}
	if dropped, err := h.st.DroppedObservations(ctx, sid); err != nil || dropped["dns"] != 3 {
		t.Errorf("the session counts %v refused, %v", dropped, err)
	}
	// A session that is not contributed stores what it likes.
	other := start("192.0.2.77:1", 5)
	if dropped, _ := h.st.DroppedObservations(ctx, other); len(dropped) != 0 {
		t.Errorf("another session counts %v refused", dropped)
	}
}

// kept returns what counts among what a network keeps.
func (h *harness) kept(network string) int64 {
	h.t.Helper()
	n, err := h.st.Used(context.Background(), "kept-prefix", network, h.svc.cfg.RetentionContributed)
	if err != nil {
		h.t.Fatal(err)
	}
	return n
}

// Everything that a session has in the store counts at its opt-in: its payloads and connections
// and page nonces, and what the probes recorded.
func TestWhatASessionHoldsIsCounted(t *testing.T) {
	ctx := context.Background()
	h := demoHarness(t)
	sid := h.visitBrowser(1)
	notes, _ := h.st.SessionNotes(ctx, sid)
	network := notes[notePrefix]
	if rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sid, `{"contribute":true}`); rec.Code != http.StatusOK {
		t.Fatalf("opt-in = %d %s", rec.Code, rec.Body)
	}
	segs, err := h.st.Segments(ctx, sid)
	if err != nil || len(segs) != 1 {
		t.Fatalf("%d segments, %v", len(segs), err)
	}
	nonces, _ := h.st.SessionNonces(ctx, sid)
	conns, err := h.st.SessionConns(ctx, sid)
	if err != nil || len(conns) != 1 || len(conns[0].Captures) != 3 || len(conns[0].Observations) != 1 {
		t.Fatalf("the connections %+v, %v", conns, err)
	}
	want := int64(sessionBytes + len(nonces)*nonceBytes + observationBytes + connBytes + 4*captureBytes + recordBytes)
	want += store.SegmentSize(segs[0]) + int64(len(conns[0].Observations[0].Data))
	for _, c := range conns[0].Captures {
		want += int64(len(c.Meta))
	}
	if got := h.kept(network); got != want || len(nonces) != 2 {
		t.Errorf("%d bytes are kept, want %d, with %d nonces", got, want, len(nonces))
	}
}

// A payload of a contributed session that its network has no room for is refused, and leaves
// nothing. A session that is not contributed is none of this.
func TestAPayloadThatIsNotKept(t *testing.T) {
	ctx := context.Background()
	h, start, choose := keptHarness(t, leastHeld)
	sid, other := start("192.0.2.77:1", 0), start("192.0.2.77:1", 0)
	send := func(sid string, n int) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/collect", strings.NewReader(string(payloadWith(sid, h.nonce(sid), uuid(n), browserRecords()))))
		req.RemoteAddr = "192.0.2.77:1"
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		return rec
	}
	if rec := choose(sid, true); rec.Code != http.StatusOK {
		t.Fatalf("opt-in = %d %s", rec.Code, rec.Body)
	}
	for range 2 { // the claim of the first is gone
		rec := send(sid, 1)
		if rec.Code != http.StatusTooManyRequests || !strings.Contains(rec.Body.String(), "rate-limited") || rec.Header().Get("Retry-After") == "" {
			t.Errorf("a payload past the share = %d %s", rec.Code, rec.Body)
		}
	}
	if segs, err := h.st.Segments(ctx, sid); len(segs) != 0 || err != nil {
		t.Errorf("%d payloads are stored, %v", len(segs), err)
	}
	if rec := send(other, 2); rec.Code != http.StatusOK {
		t.Errorf("a payload of a session that is not contributed = %d %s", rec.Code, rec.Body)
	}
	h.svc.cfg.Rates.KeptPerPrefix = 1 << 20
	if rec := send(sid, 1); rec.Code != http.StatusOK {
		t.Errorf("a payload within the share = %d %s", rec.Code, rec.Body)
	}
	segs, _ := h.st.Segments(ctx, sid)
	if got := h.kept("192.0.2.0/24"); len(segs) != 1 || got != leastHeld+segmentBytes(segs[0]) {
		t.Errorf("%d payloads, and %d bytes are kept", len(segs), got)
	}
}

// A connection of a contributed session that its network has no room for is bound without its
// captures, as one past the hour's captures is. Of these a session takes a few.
func TestConnectionsThatAreNotKept(t *testing.T) {
	ctx := context.Background()
	h, start, choose := keptHarness(t, 1<<20)
	sid, other := start("192.0.2.77:1", 0), start("192.0.2.77:1", 0)
	bind := func(sid, id string) store.ConnRecord {
		t.Helper()
		h.svc.bindLive(store.WithConnID(ctx, id), sid)
		rec, ok, err := h.st.ConnRecord(ctx, id)
		if !ok || err != nil {
			t.Fatal(ok, err)
		}
		return rec
	}
	shared := h.openConn(0x0a0a)
	bind(other, shared)
	if rec := choose(sid, true); rec.Code != http.StatusOK {
		t.Fatalf("opt-in = %d %s", rec.Code, rec.Body)
	}
	before := h.kept("192.0.2.0/24")
	first := bind(sid, h.openConn(0x0a0a))
	if len(first.Captures) != 3 || first.Dropped != 0 || !slices.Contains(first.Sessions, sid) {
		t.Errorf("a connection within the share: %+v", first)
	}
	if got := h.kept("192.0.2.0/24") - before; got != connHeld(first) {
		t.Errorf("the connection counts %d, want %d", got, connHeld(first))
	}
	h.svc.ForgetConn(first.ID) // it is not counted again
	h.svc.TrackConn(first.ID)
	bind(sid, first.ID)
	if got := h.kept("192.0.2.0/24") - before; got != connHeld(first) {
		t.Errorf("the connection counts %d once it is bound again, want %d", got, connHeld(first))
	}

	h.svc.cfg.Rates.KeptPerPrefix = h.kept("192.0.2.0/24")
	for i := range keptConns + 2 {
		rec := bind(sid, h.openConn(0x0a0a))
		taken := i < keptConns-1
		if bound := slices.Contains(rec.Sessions, sid); bound != taken {
			t.Errorf("connection %d past the share is bound: %v", i, bound)
		}
		if taken && (len(rec.Captures) != 0 || rec.Dropped != 3) {
			t.Errorf("connection %d past the share has %d captures, dropped %d", i, len(rec.Captures), rec.Dropped)
		}
	}
	// One that another session uses keeps what that one's bundle shows.
	if rec := bind(sid, shared); len(rec.Captures) != 3 || slices.Contains(rec.Sessions, sid) {
		t.Errorf("a shared connection: %+v", rec)
	}
	if rec := bind(other, h.openConn(0x0a0a)); len(rec.Captures) != 3 || !slices.Contains(rec.Sessions, other) {
		t.Errorf("a connection of another session: %+v", rec)
	}
	if got, want := h.kept("192.0.2.0/24"), h.svc.cfg.Rates.KeptPerPrefix; got != want {
		t.Errorf("%d bytes are kept, want %d", got, want)
	}
	if _, err := h.svc.RebuildBundle(ctx, sid); err != nil {
		t.Error(err)
	}
}

// Page nonces of a contributed session count, and are not refused.
func TestNoncesOfAContributedSessionCount(t *testing.T) {
	h, start, choose := keptHarness(t, leastHeld+nonceBytes)
	sid := start("192.0.2.77:1", 0)
	if rec := choose(sid, true); rec.Code != http.StatusOK {
		t.Fatalf("opt-in = %d %s", rec.Code, rec.Body)
	}
	for i := range 3 {
		if rec := h.demoCall(http.MethodPost, "/session", sid, ""); rec.Code != http.StatusOK {
			t.Fatalf("POST /session = %d %s", rec.Code, rec.Body)
		}
		if got := h.kept("192.0.2.0/24"); got != leastHeld+nonceBytes {
			t.Errorf("after %d more nonces %d bytes are kept", i+1, got)
		}
	}
}

// endlessBackend takes no feed item for a while.
type endlessBackend struct {
	store.Backend
	refuses bool
}

func (b *endlessBackend) IncrAppend(ctx context.Context, counter, list string, ttl time.Duration, value []byte) (int64, error) {
	if b.refuses {
		return 0, errors.New("test: the backend failed")
	}
	return b.Backend.IncrAppend(ctx, counter, list, ttl, value)
}

// A deletion whose end cannot be told to the bundle feed, or to the index, has deleted the visit,
// and the sweep comes back until it is told.
func TestDeletionsAreToldToTheFeed(t *testing.T) {
	ctx := context.Background()
	for _, what := range []string{"feed", "index"} {
		for _, sweep := range []bool{false, true} {
			t.Run(fmt.Sprint(what, ", by the sweep ", sweep), func(t *testing.T) {
				h := demoHarness(t)
				h.svc.cfg.IndexDir = t.TempDir()
				backend := &endlessBackend{Backend: store.NewMemoryBackend(func() time.Time { return h.now })}
				h.over(backend)
				sid := h.visitBrowser(1)
				entry := filepath.Join(h.svc.cfg.IndexDir, store.SafeName(sid))
				if _, err := os.Stat(entry); err != nil {
					t.Fatal(err)
				}
				told := func() (n int) {
					items, _, err := h.st.Feed(ctx, "", 100)
					if err != nil {
						t.Fatal(err)
					}
					for _, it := range items {
						if it.Type == store.FeedDeleted && it.SID == sid {
							n++
						}
					}
					return n
				}
				if what == "feed" {
					backend.refuses = true
				} else { // a directory that is not empty cannot be removed
					if err := errors.Join(os.Remove(entry), os.MkdirAll(filepath.Join(entry, "x"), 0o700)); err != nil {
						t.Fatal(err)
					}
				}
				if sweep {
					h.now = h.now.Add(2 * time.Hour)
					if n, err := h.svc.SweepRetention(ctx); n != 0 || err == nil {
						t.Errorf("the sweep deleted %d, %v", n, err)
					}
				} else if rec := h.demoCall(http.MethodDelete, "/v1/report", sid, ""); rec.Code != http.StatusOK {
					t.Errorf("the deletion = %d %s", rec.Code, rec.Body)
				}
				if _, ok, _ := h.st.Session(ctx, sid); ok {
					t.Error("the session is there")
				}
				if segs, _ := h.st.Segments(ctx, sid); len(segs) != 0 {
					t.Error("its payloads are there")
				}
				if n, err := h.svc.SweepRetention(ctx); n != 0 || err == nil {
					t.Errorf("the next sweep deleted %d, %v", n, err)
				}
				backend.refuses = false
				if what == "index" {
					if err := os.Remove(filepath.Join(entry, "x")); err != nil {
						t.Fatal(err)
					}
				}
				h.now = h.now.Add(2 * time.Hour)
				if n, err := h.svc.SweepRetention(ctx); n != 1 || err != nil {
					t.Errorf("a later sweep deleted %d, %v", n, err)
				}
				if told() == 0 {
					t.Error("the feed has no word of the deletion")
				}
				if _, err := os.Stat(entry); !errors.Is(err, fs.ErrNotExist) {
					t.Errorf("the index has the session: %v", err)
				}
				if marked, _ := h.st.Deleting(ctx, sid); marked {
					t.Error("the deletion has not ended")
				}
				again := told()
				if n, err := h.svc.SweepRetention(ctx); n != 0 || err != nil || told() != again {
					t.Errorf("one more sweep deleted %d, %v", n, err)
				}
			})
		}
	}
}

// stubbornBackend cannot delete the keys of one session.
type stubbornBackend struct {
	store.Backend
	sid string
}

func (b *stubbornBackend) Del(ctx context.Context, keys ...string) error {
	for _, k := range keys {
		if b.sid != "" && strings.Contains(k, b.sid) {
			return errors.New("test: the backend failed")
		}
	}
	return b.Backend.Del(ctx, keys...)
}

// refusingBackend refuses to write its file anew.
type refusingBackend struct {
	store.Backend
	asked atomic.Int64
}

func (b *refusingBackend) RewriteLog(context.Context) (bool, error) {
	b.asked.Add(1)
	return false, errors.New("test: the command is unknown")
}

// The store is asked for it again and again, and a refusal is logged once.
func TestRewritesOfTheStoresFile(t *testing.T) {
	h := demoHarness(t)
	backend := &refusingBackend{Backend: store.NewMemoryBackend(nil)}
	h.over(backend)
	var logs bytes.Buffer
	h.svc.log = slog.New(slog.NewTextHandler(&logs, nil))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { h.svc.runRewrites(ctx, time.Millisecond); close(done) }()
	for deadline := time.Now().Add(5 * time.Second); backend.asked.Load() < 4 && time.Now().Before(deadline); {
		time.Sleep(time.Millisecond)
	}
	cancel()
	<-done
	if n := backend.asked.Load(); n < 4 || strings.Count(logs.String(), "the command is unknown") != 1 {
		t.Errorf("asked %d times:\n%s", n, logs.String())
	}
}

// forgetfulBackend cannot read when the retention of one session ends.
type forgetfulBackend struct {
	store.Backend
	sid string
}

func (b *forgetfulBackend) Get(ctx context.Context, key string) ([]byte, bool, error) {
	if b.sid != "" && strings.Contains(key, b.sid) && strings.HasSuffix(key, ":retain") {
		return nil, false, errors.New("test: the backend failed")
	}
	return b.Backend.Get(ctx, key)
}

// A session whose sweep fails before its deletion begins stays in the hour that it is filed in. The
// hours after it, which were swept, do not take the sweep past it.
func TestTheSweepComesBackToAFailure(t *testing.T) {
	ctx := context.Background()
	h := demoHarness(t)
	forgetful := &forgetfulBackend{Backend: store.NewMemoryBackend(func() time.Time { return h.now })}
	h.over(forgetful)
	failed := h.visitBrowser(1)
	h.now = h.now.Add(90 * time.Minute)
	later := h.visitBrowser(2)
	h.now = h.now.Add(4 * time.Hour) // the hours of both are over
	forgetful.sid = failed
	if n, err := h.svc.SweepRetention(ctx); n != 1 || err == nil {
		t.Errorf("the sweep deleted %d, %v", n, err)
	}
	if _, ok, _ := h.st.Session(ctx, later); ok {
		t.Error("the session without a failure is still there")
	}
	forgetful.sid = ""
	if n, err := h.svc.SweepRetention(ctx); n != 1 || err != nil {
		t.Errorf("the next one deleted %d, %v", n, err)
	}
	if _, kept, _ := h.st.RetainUntil(ctx, failed); kept {
		t.Error("the session that failed is kept")
	}
	if n, err := h.svc.SweepRetention(ctx); n != 0 || err != nil { // a deletion files it once more
		t.Errorf("the one after that deleted %d, %v", n, err)
	}
	if buckets, err := h.st.DueRetentions(ctx); err != nil || len(buckets) != 0 {
		t.Errorf("left to sweep: %+v, %v", buckets, err)
	}
}

// One session that cannot be deleted does not keep the others: the sweep goes on, and deletes it
// later.
func TestTheSweepGoesOnAfterAFailure(t *testing.T) {
	ctx := context.Background()
	h := demoHarness(t)
	stubborn := &stubbornBackend{Backend: store.NewMemoryBackend(func() time.Time { return h.now })}
	h.over(stubborn)
	var sids []string
	for i := range 5 {
		sids = append(sids, h.visitBrowser(i+1))
	}
	stubborn.sid = sids[1]
	h.now = h.now.Add(2 * time.Hour)
	for range 2 {
		n, err := h.svc.SweepRetention(ctx)
		if err == nil || !strings.Contains(err.Error(), sids[1]) {
			t.Errorf("the sweep reports %v", err)
		}
		t.Logf("%d deleted", n)
		for _, sid := range sids {
			if _, ok, _ := h.st.Session(ctx, sid); ok {
				t.Errorf("session %s is still there", sid)
			}
			if until, kept, _ := h.st.RetainUntil(ctx, sid); kept != (sid == sids[1]) {
				t.Errorf("session %s is kept until %v, %v", sid, until, kept)
			}
		}
		h.now = h.now.Add(3 * time.Hour) // its hour stays to be swept
	}
	stubborn.sid = ""
	if n, err := h.svc.SweepRetention(ctx); n != 1 || err != nil {
		t.Errorf("the sweep deleted %d, %v", n, err)
	}
	if _, kept, _ := h.st.RetainUntil(ctx, sids[1]); kept {
		t.Error("the session is kept")
	}
	if n, err := h.svc.SweepRetention(ctx); n != 0 || err != nil {
		t.Errorf("the next one deleted %d, %v", n, err)
	}
}
