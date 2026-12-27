package ingest

import (
	"bytes"
	"context"
	"encoding/json"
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

// leastHeld is what a session holds that has done nothing yet but opt in.
const leastHeld = sessionBytes + nonceBytes + visitorBytes

// What the sessions that a network contributes have in the store stays in its memory for a month, so
// that is bounded by itself: past its share an opt-in is refused, and changes nothing.
func TestWhatANetworkContributesIsBounded(t *testing.T) {
	ctx := context.Background()
	h, start, choose := keptHarness(t, 2*leastHeld+2*visitorBytes+5*observationBytes+againItems*feedItemBytes)
	first := start("192.0.2.77:1", 3)
	if rec := choose(first, true); rec.Code != http.StatusOK {
		t.Fatalf("the first opt-in = %d %s", rec.Code, rec.Body)
	}
	// A choice that goes back and forth counts once, but for the visitor ids that it issues and the
	// feed items that it makes.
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
	if n, err := h.st.VisitorCount(ctx, second); n != 0 || err != nil {
		t.Errorf("the session is filed under %d visitor ids, %v", n, err)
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
	want := int64(sessionBytes + len(nonces)*nonceBytes + visitorBytes + observationBytes + connBytes + 4*captureBytes + recordBytes)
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

// A capture that comes once its connection is bound to a contributed session, as HTTP/3 SETTINGS
// can, counts among what its network keeps, and is not stored without room (review round 1 of
// #128). For a session that is not contributed, it counts nowhere.
func TestLateCapturesAreKept(t *testing.T) {
	ctx := context.Background()
	h, start, choose := keptHarness(t, 1<<20)
	const network = "192.0.2.0/24"
	sid, other := start("192.0.2.77:1", 0), start("192.0.2.77:1", 0)
	if rec := choose(sid, true); rec.Code != http.StatusOK {
		t.Fatalf("opt-in = %d %s", rec.Code, rec.Body)
	}
	id := h.openConn(0x0a0a)
	h.svc.bindLive(store.WithConnID(ctx, id), sid)
	before := h.kept(network)
	if !h.svc.KeepLateCapture(ctx, id, 300) {
		t.Fatal("a late capture within the share is refused")
	}
	if got := h.kept(network) - before; got != captureBytes+300 {
		t.Errorf("the late capture counts %d, want %d", got, captureBytes+300)
	}
	h.svc.cfg.Rates.KeptPerPrefix = h.kept(network)
	if h.svc.KeepLateCapture(ctx, id, 300) {
		t.Error("a late capture past the share is stored")
	}
	if rec, _, _ := h.st.ConnRecord(ctx, id); rec.Dropped != 1 {
		t.Errorf("the refused capture is not counted as dropped: %d", rec.Dropped)
	}
	notKept := h.openConn(0x0a0a)
	h.svc.bindLive(store.WithConnID(ctx, notKept), other)
	if !h.svc.KeepLateCapture(ctx, notKept, 300) || h.kept(network) != h.svc.cfg.Rates.KeptPerPrefix {
		t.Error("a late capture of a session that is not contributed is refused, or counts")
	}
}

// A session whose visitor opted out again is kept for its hour, so nothing of it is refused for
// what its network keeps. If its visitor opts in once more, all that it has by then counts, and the
// feed items of the change.
func TestWhatIsNotContributedIsNotRefused(t *testing.T) {
	ctx := context.Background()
	h, start, choose := keptHarness(t, 1<<20)
	const network = "192.0.2.0/24"
	sid := start("192.0.2.77:1", 1)
	for _, contribute := range []bool{true, false} {
		if rec := choose(sid, contribute); rec.Code != http.StatusOK {
			t.Fatalf("contribute %v = %d %s", contribute, rec.Code, rec.Body)
		}
		if contribute { // this counts at once, and not again
			if err := h.st.ObserveNonce(ctx, h.nonce(sid), probeObservation("dns", 2000)); err != nil {
				t.Fatal(err)
			}
		}
	}
	counted := h.kept(network)
	h.svc.cfg.Rates.KeptPerPrefix = counted
	id := h.openConn(0x0a0a)
	h.svc.bindLive(store.WithConnID(ctx, id), sid)
	if rec, _, err := h.st.ConnRecord(ctx, id); err != nil || len(rec.Captures) != 3 || rec.Dropped != 0 || !slices.Contains(rec.Sessions, sid) {
		t.Errorf("a connection after the opt-out: %+v, %v", rec, err)
	}
	if status, _, raw := h.collect(payloadWith(sid, h.nonce(sid), uuid(1), browserRecords()), nil); status != http.StatusOK {
		t.Errorf("a payload after the opt-out = %d %s", status, raw)
	}
	if err := h.st.ObserveNonce(ctx, h.nonce(sid), probeObservation("dns", 1)); err != nil {
		t.Errorf("an observation after the opt-out: %v", err)
	}
	if got := h.kept(network); got != counted {
		t.Errorf("%d bytes are kept, want %d", got, counted)
	}
	if rec := choose(sid, true); rec.Code != http.StatusTooManyRequests {
		t.Errorf("an opt-in without room = %d %s", rec.Code, rec.Body)
	}
	h.svc.cfg.Rates.KeptPerPrefix = 1 << 20
	if rec := choose(sid, true); rec.Code != http.StatusOK {
		t.Errorf("an opt-in with room = %d %s", rec.Code, rec.Body)
	}
	held, err := h.svc.heldBytes(ctx, sid)
	// and what the opt-out and this opt-in make in the feed
	held += againItems * feedItemBytes
	if got := h.kept(network); err != nil || got < held-2*nonceBytes || got > held+2*nonceBytes || got <= counted { // the harness's nonces count only when they are found
		t.Errorf("%d bytes are kept, want %d, %v", got, held, err)
	}
}

// A session is filed under a few visitor ids, which count among what its network keeps, however
// often its visitor opts in without the cookie. They go with the session.
func TestVisitorIDsOfASession(t *testing.T) {
	ctx := context.Background()
	h, start, choose := keptHarness(t, 1<<20)
	sid := start("192.0.2.77:1", 0)
	ids := map[string]bool{}
	for i := range 2 * store.MaxVisitors {
		rec := choose(sid, true)
		if i >= store.MaxVisitors {
			if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") == "" || len(rec.Result().Cookies()) != 0 {
				t.Errorf("opt-in %d = %d %s", i, rec.Code, rec.Body)
			}
			continue
		}
		if rec.Code != http.StatusOK {
			t.Fatalf("opt-in %d = %d %s", i, rec.Code, rec.Body)
		}
		for _, c := range rec.Result().Cookies() {
			if c.Name == FirstPartyCookie {
				ids[visitorID(c.Value)] = true
			}
		}
		if got, want := h.kept("192.0.2.0/24"), int64(leastHeld+i*visitorBytes); got != want {
			t.Errorf("after %d opt-ins %d bytes are kept, want %d", i+1, got, want)
		}
	}
	if len(ids) != store.MaxVisitors {
		t.Errorf("%d visitor ids were issued", len(ids))
	}
	if is, _ := h.st.Contribution(ctx, sid); !is {
		t.Error("the session does not contribute any more")
	}
	h.now = h.now.Add(time.Minute) // the requests of the last one are too many
	if rec := h.demoCall(http.MethodDelete, "/v1/report", sid, ""); rec.Code != http.StatusOK {
		t.Fatalf("the deletion = %d %s", rec.Code, rec.Body)
	}
	for id := range ids {
		if sids, err := h.st.VisitorSessions(ctx, id); len(sids) != 0 || err != nil {
			t.Errorf("visitor %s still has %v, %v", id, sids, err)
		}
	}
	// Without room for another id, an opt-in under one is refused.
	sid = start("198.51.100.7:1", 0)
	h.svc.cfg.Rates.KeptPerPrefix = leastHeld
	if rec := choose(sid, true); rec.Code != http.StatusOK {
		t.Fatalf("opt-in = %d %s", rec.Code, rec.Body)
	}
	if rec := choose(sid, true); rec.Code != http.StatusTooManyRequests || !strings.Contains(rec.Body.String(), "contributes as much") {
		t.Errorf("an opt-in without room = %d %s", rec.Code, rec.Body)
	}
	if n, _ := h.st.VisitorCount(ctx, sid); n != 1 {
		t.Errorf("the session is filed under %d visitor ids", n)
	}
}

// A session saves a few re-visit tests, which count as well, and go with it.
func TestRevisitTestsOfASession(t *testing.T) {
	ctx := context.Background()
	h := demoHarness(t)
	sid := h.visitBrowser(1)
	h.analyse(sid, map[string]string{"browserFP": "b1", "deviceFP": "d1", "networkFP": "n1"}, map[string]string{"env.navigator": "h1"})
	if rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sid, `{"contribute":true}`); rec.Code != http.StatusOK {
		t.Fatalf("opt-in = %d %s", rec.Code, rec.Body)
	}
	h.analyse(sid, map[string]string{"browserFP": "b1", "deviceFP": "d1", "networkFP": "n1"}, map[string]string{"env.navigator": "h1"})
	notes, _ := h.st.SessionNotes(ctx, sid)
	before := h.kept(notes[notePrefix])
	var ids []string
	for i := range store.MaxRevisits + 2 {
		rec := h.demoCall(http.MethodPost, "/v1/revisit-tests", sid, `{}`)
		if want := map[bool]int{true: http.StatusCreated, false: http.StatusTooManyRequests}[i < store.MaxRevisits]; rec.Code != want || want == http.StatusTooManyRequests && rec.Header().Get("Retry-After") == "" {
			t.Errorf("test %d = %d %s", i, rec.Code, rec.Body)
		}
		var test struct{ TestID string }
		if json.Unmarshal(rec.Body.Bytes(), &test); test.TestID != "" {
			ids = append(ids, test.TestID)
		}
	}
	if got := h.kept(notes[notePrefix]) - before; got != store.MaxRevisits*revisitBytes || len(ids) != store.MaxRevisits {
		t.Errorf("%d tests count %d bytes", len(ids), got)
	}
	if rec := h.demoCall(http.MethodDelete, "/v1/report", sid, ""); rec.Code != http.StatusOK {
		t.Fatalf("the deletion = %d %s", rec.Code, rec.Body)
	}
	for _, id := range ids {
		if _, state, err := h.st.Revisit(ctx, id); state != store.RevisitUnknown || err != nil {
			t.Errorf("test %s is known after the deletion: %v, %v", id, state, err)
		}
	}
}

// Whoever keeps the cookie of a session that was replaced gets a few tokens of the one that
// replaced it, and no more.
func TestTokensOfASession(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin}
		c.Limits = DefaultLimits()
		c.Limits.MaxSessionSegments = 2
		c.Rates = Rates{Window: time.Minute}
	})
	old := h.session()
	h.fill(old)
	for i := range 2 * store.MaxTokens {
		rec := h.demoCall(http.MethodPost, "/session", old.SID, "")
		if want := map[bool]int{true: http.StatusOK, false: http.StatusTooManyRequests}[i < store.MaxTokens]; rec.Code != want {
			t.Errorf("POST /session %d = %d %s", i, rec.Code, rec.Body)
		}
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

// A deletion whose end cannot be told to the bundle feed has deleted the visit, and the sweep comes
// back until it is told. One that cannot remove the index entry has failed: the bundle's files stay
// while that is there. The feed is told once in either case, and the session is filed once.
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
				// Its visitor opted in and out, so that the feed names it (AppendFeed); it is kept for
				// the visit's hour all the same.
				if err := h.st.SetContribution(ctx, sid, false); err != nil {
					t.Fatal(err)
				}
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
				} else if rec := h.demoCall(http.MethodDelete, "/v1/report", sid, ""); rec.Code != map[string]int{"feed": http.StatusOK, "index": http.StatusInternalServerError}[what] {
					t.Errorf("the deletion = %d %s", rec.Code, rec.Body)
				}
				if _, ok, _ := h.st.Session(ctx, sid); ok {
					t.Error("the session is there")
				}
				if segs, _ := h.st.Segments(ctx, sid); len(segs) != 0 {
					t.Error("its payloads are there")
				}
				for range 9 * 24 * 2 { // for longer than a bucket lasts
					h.now = h.now.Add(30 * time.Minute)
					n, err := h.svc.SweepRetention(ctx)
					if n != 0 || err == nil || strings.Count(err.Error(), "session "+sid+": ingest:") != 1 {
						t.Fatalf("the next sweep deleted %d, %v", n, err)
					}
					buckets, err := h.st.DueRetentions(ctx)
					if err != nil || len(buckets) != 1 || len(buckets[0].SIDs) != 1 {
						t.Fatalf("the session is filed %+v, %v", buckets, err)
					}
				}
				if want := map[string]int{"feed": 0, "index": 1}[what]; told() != want {
					t.Errorf("the feed is told %d times of a deletion that has not ended, want %d", told(), want)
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
				if told() != 1 {
					t.Errorf("the feed is told %d times of the deletion", told())
				}
				if _, err := os.Stat(entry); !errors.Is(err, fs.ErrNotExist) {
					t.Errorf("the index has the session: %v", err)
				}
				if marked, _ := h.st.Deleting(ctx, sid); marked {
					t.Error("the deletion has not ended")
				}
				if n, err := h.svc.SweepRetention(ctx); n != 0 || err != nil || told() != 1 {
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

// rewritingBackend writes its file anew, now and then.
type rewritingBackend struct {
	store.Backend
	asked atomic.Int64
}

func (b *rewritingBackend) RewriteLog(context.Context) (store.Rewrite, error) {
	switch n := b.asked.Add(1); {
	case n <= 3:
		return store.Rewrite{Asked: true}, nil
	case n <= 6:
		return store.Rewrite{Asked: true, Failed: true}, nil
	case n <= 9:
		return store.Rewrite{}, errors.New("test: the command is unknown")
	case n <= 12:
		return store.Rewrite{Asked: true}, nil
	}
	return store.Rewrite{}, errors.New("test: the command is forbidden")
}

// The store is asked for it again and again. When it begins to fail that is logged, and when it
// works again.
func TestRewritesOfTheStoresFile(t *testing.T) {
	h := demoHarness(t)
	backend := &rewritingBackend{Backend: store.NewMemoryBackend(nil)}
	h.over(backend)
	var logs bytes.Buffer
	h.svc.log = slog.New(slog.NewTextHandler(&logs, nil))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { h.svc.runRewrites(ctx, time.Millisecond); close(done) }()
	for deadline := time.Now().Add(5 * time.Second); backend.asked.Load() < 16 && time.Now().Before(deadline); {
		time.Sleep(time.Millisecond)
	}
	cancel()
	<-done
	lines := strings.Count(logs.String(), "\n")
	if n := backend.asked.Load(); n < 16 || lines != 3 || !strings.Contains(logs.String(), "anew again") || !strings.Contains(logs.String(), "is forbidden") || strings.Contains(logs.String(), "is unknown") {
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
