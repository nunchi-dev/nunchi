package ingest

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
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

// What the probes recorded of the sessions that a network contributes stays in the store's memory
// for a month, so that is bounded by itself: past its share an opt-in is refused, and changes
// nothing.
func TestWhatANetworkContributesIsBounded(t *testing.T) {
	ctx := context.Background()
	h, start, choose := keptHarness(t, 5*observationBytes)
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
	if rec := choose(start("192.0.2.5:1", 1), true); rec.Code != http.StatusTooManyRequests {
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
	h, start, choose := keptHarness(t, 4*observationBytes)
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
