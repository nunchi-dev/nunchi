package ingest

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Review finding contracts-api-6 (W7): a contribution outlives its session cookie, so the visitor
// cookie (a secret token; bundles carry only the id derived from it) reaches earlier
// contributions, and opting out or deleting reaches them too.

func (h *harness) reportWithVisitor(sid, vid string) map[string]any {
	h.t.Helper()
	rec := h.demoCallVisitor(http.MethodGet, "/v1/report", sid, vid, "")
	if rec.Code != http.StatusOK {
		h.t.Fatalf("GET /v1/report = %d %s", rec.Code, rec.Body)
	}
	if err := h.svc.Validator().Validate(SchemaVisitorReport, rec.Body.Bytes()); err != nil {
		h.t.Fatalf("the report violates schemas/visitor-report.schema.json (#43): %v\n%s", err, rec.Body)
	}
	var doc map[string]any
	json.Unmarshal(rec.Body.Bytes(), &doc)
	return doc
}

func optIn(h *harness, sid, vid string) string {
	h.t.Helper()
	rec := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", sid, vid, `{"contribute":true}`)
	cookies := rec.Result().Cookies()
	if rec.Code != http.StatusOK || len(cookies) != 1 || !visitorTokenRE.MatchString(cookies[0].Value) {
		h.t.Fatalf("opt-in = %d %s %+v", rec.Code, rec.Body, cookies)
	}
	return cookies[0].Value
}

func TestEarlierContributionsFollowTheVisitorCookie(t *testing.T) {
	h := demoHarness(t)
	ctx := context.Background()
	start := h.now
	first := h.visitBrowser(1)
	vid := optIn(h, first, "")

	// Eight days later the session cookie is gone, and the visitor comes back.
	h.now = h.now.Add(8 * 24 * time.Hour)
	second := h.visitBrowser(2)
	if again := optIn(h, second, vid); again != vid {
		t.Errorf("opting in again replaced the visitor cookie")
	}
	doc := h.reportWithVisitor(second, vid)
	if n, _ := at(doc, "storage", "earlierContributions", "sessions").(float64); n != 1 ||
		at(doc, "storage", "earlierContributions", "retainUntil") != formatTime(start.Add(30*24*time.Hour)) {
		t.Errorf("earlierContributions = %v", at(doc, "storage", "earlierContributions"))
	}
	if doc := h.report(second); at(doc, "storage", "earlierContributions") != nil {
		t.Errorf("without the visitor cookie: %v", at(doc, "storage", "earlierContributions"))
	}

	// The id that bundles and reports carry is no handle.
	fpid := visitorID(vid)
	if rec := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", "", fpid, `{"contribute":false}`); rec.Code != http.StatusNotFound {
		t.Errorf("opt-out with the firstPartyId as cookie = %d %s", rec.Code, rec.Body)
	}
	h.demoCallVisitor(http.MethodDelete, "/v1/report", "", fpid, "")
	if c, _ := h.st.Contribution(ctx, first); !c {
		t.Fatal("the firstPartyId withdrew or deleted the first contribution")
	}

	// Opting out on the second visit withdraws the first as well. Its hour is long over, so its
	// data goes at once; the visitor cookie is cleared last.
	rec := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", second, vid, `{"contribute":false}`)
	var state map[string]any
	json.Unmarshal(rec.Body.Bytes(), &state)
	if rec.Code != http.StatusOK || state["contributing"] != false || state["earlierContributions"] != nil {
		t.Fatalf("opt-out = %d %s", rec.Code, rec.Body)
	}
	if c := rec.Result().Cookies(); len(c) != 1 || c[0].Name != FirstPartyCookie || c[0].MaxAge >= 0 {
		t.Errorf("the visitor cookie was not cleared: %+v", c)
	}
	if c, _ := h.st.Contribution(ctx, first); c {
		t.Error("the first contribution was not withdrawn")
	}
	if _, ok, _ := h.st.BundleOf(ctx, first); ok {
		t.Error("the first visit's data outlived its hour")
	}
	deleted := false
	items, _, _ := h.st.Feed(ctx, "", 1000)
	for _, it := range items {
		if it.SID == first && it.Type == "deleted" {
			deleted = true
		}
	}
	if !deleted {
		t.Error("no tombstone for the first visit in the bundle feed")
	}
	if rec := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", "", vid, `{"contribute":false}`); rec.Code != http.StatusNotFound {
		t.Errorf("opt-out after everything went = %d", rec.Code)
	}
}

func TestVisitorCookieAloneWithdrawsAndDeletes(t *testing.T) {
	h := demoHarness(t)
	ctx := context.Background()
	start := h.now
	first := h.visitBrowser(1)
	vid := optIn(h, first, "")

	// Within the visit's hour, with the session cookie lost: the withdrawal keeps the data until
	// the hour ends and answers that nothing is stored for this request.
	h.now = h.now.Add(10 * time.Minute)
	rec := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", "", vid, `{"contribute":false}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"stored":false`) {
		t.Fatalf("opt-out with the visitor cookie alone = %d %s", rec.Code, rec.Body)
	}
	if c, _ := h.st.Contribution(ctx, first); c {
		t.Error("not withdrawn")
	}
	if until, ok, _ := h.st.RetainUntil(ctx, first); !ok || !until.Equal(start.Add(time.Hour)) {
		t.Errorf("retention = %v %v, want the visit's hour", until, ok)
	}

	// Opting in again, then deleting with the visitor cookie alone.
	vid = optIn(h, first, "")
	rec = h.demoCallVisitor(http.MethodDelete, "/v1/report", "", vid, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"earlierContributions":null`) {
		t.Fatalf("DELETE with the visitor cookie alone = %d %s", rec.Code, rec.Body)
	}
	if len(rec.Result().Cookies()) != 2 {
		t.Errorf("both cookies are cleared: %+v", rec.Result().Cookies())
	}
	if _, ok, _ := h.st.Session(ctx, first); ok {
		t.Error("the contributed session was not deleted")
	}
	if rec := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", "", "", `{"contribute":false}`); rec.Code != http.StatusNotFound {
		t.Errorf("opt-out with neither cookie = %d", rec.Code)
	}
}

// The demo contract (#43 abf8f6f): when the visit's hour is over, an opt-out deletes an earlier
// session within the request but leaves the current one to the next retention sweep; until then
// the answer shows it, with retainUntil at the end of its hour.
func TestOptOutLeavesTheCurrentSessionToTheSweep(t *testing.T) {
	h := demoHarness(t)
	ctx := context.Background()
	start := h.now
	sid := h.visitBrowser(1)
	vid := optIn(h, sid, "")

	h.now = h.now.Add(2 * time.Hour) // the tab stayed open past the visit's hour
	rec := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", sid, vid, `{"contribute":false}`)
	var state map[string]any
	json.Unmarshal(rec.Body.Bytes(), &state)
	if rec.Code != http.StatusOK || state["stored"] != true || state["contributing"] != false ||
		state["retainUntil"] != formatTime(start.Add(time.Hour)) {
		t.Fatalf("opt-out = %d %s", rec.Code, rec.Body)
	}
	if c, _ := h.st.Contribution(ctx, sid); c {
		t.Error("the current session's contribution was not withdrawn")
	}
	if _, ok, _ := h.st.BundleOf(ctx, sid); !ok {
		t.Fatal("the current session was deleted within the request that answers for it")
	}
	if n, err := h.svc.SweepRetention(ctx); err != nil || n == 0 {
		t.Fatalf("sweep = %d, %v", n, err)
	}
	if _, ok, _ := h.st.BundleOf(ctx, sid); ok {
		t.Error("the sweep left the withdrawn session")
	}
	if _, ok, _ := h.st.Session(ctx, sid); ok {
		t.Error("the sweep left the withdrawn session's state")
	}
}

// The opt-in that issues a visitor's cookie writes its firstPartyId into that session's evidence:
// without it, the session that started a visitor's contributions could not be linked to the
// later ones (W5, review finding analysis-metrics-matching-r3-1).
func TestOptInRecordsTheFirstPartyID(t *testing.T) {
	h := demoHarness(t)
	ctx := context.Background()
	sid := h.visitBrowser(1)
	if rec := h.serverRecord(sid, "storage.persistence-audit"); rec != nil {
		t.Fatalf("a visit without a visitor cookie has the record %v", rec)
	}
	sealed := func() int {
		items, _, _ := h.st.Feed(ctx, "", 1000)
		n := 0
		for _, it := range items {
			if it.SID == sid && it.Type == store.FeedSealed {
				n++
			}
		}
		return n
	}
	before := sealed()
	first := optIn(h, sid, "")
	rec := h.serverRecord(sid, "storage.persistence-audit")
	if rec["firstPartyId"] != visitorID(first) {
		t.Fatalf("the record after the opt-in = %v, want firstPartyId %s", rec, visitorID(first))
	}
	if _, has := rec["otherFirstPartyIds"]; has {
		t.Errorf("otherFirstPartyIds is present without another id: %v", rec)
	}
	if n := sealed() - before; n != 1 {
		t.Errorf("the opt-in resealed the bundle %d times, want once", n)
	}
	if got, want := h.manifest(sid).RetainUntil, formatTime(h.now.Add(30*24*time.Hour)); got != want {
		t.Errorf("retainUntil of the bundle that holds the record = %s, want %s", got, want)
	}
	if strings.Contains(h.bundleText(sid), first[2:]) {
		t.Error("the visitor cookie's secret is in the bundle")
	}
	// Renewing the cookie records nothing new.
	if again := optIn(h, sid, first); again != first {
		t.Fatal("opting in again replaced the visitor cookie")
	}
	if log, _ := h.svc.visitorLog(ctx, sid); len(log) != 1 {
		t.Errorf("ids recorded after a renewal = %+v", log)
	}

	// The later visit that carries the cookie holds the same id: the two are one visitor.
	later := h.visitBrowser(2)
	h.sessionAfter(later, first)
	h.sealPending() // the session's second reseal in a minute is the sweep's
	if rec := h.serverRecord(later, "storage.persistence-audit"); rec["firstPartyId"] != visitorID(first) {
		t.Errorf("the later visit's record = %v", rec)
	}

	// An opt-out clears the cookie; the next opt-in issues another. The record names the id the
	// browser holds now, and the one it held before beside it.
	if rec := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", sid, first, `{"contribute":false}`); rec.Code != http.StatusOK {
		t.Fatalf("opt-out = %d %s", rec.Code, rec.Body)
	}
	second := optIn(h, sid, "")
	if second == first {
		t.Fatal("the second opt-in issued the first cookie again")
	}
	rec = h.serverRecord(sid, "storage.persistence-audit")
	others, _ := rec["otherFirstPartyIds"].([]any)
	if rec["firstPartyId"] != visitorID(second) || len(others) != 1 || others[0] != visitorID(first) {
		t.Errorf("the record after a second opt-in = %v", rec)
	}
}

// The ids of one session are bounded, whatever cookies a client sends.
func TestFirstPartyIDsAreBounded(t *testing.T) {
	h := demoHarness(t)
	ctx := context.Background()
	sid := h.visitBrowser(1)
	for i := 0; i < maxVisitorIDs+4; i++ {
		token, err := newVisitorToken()
		if err != nil {
			t.Fatal(err)
		}
		h.sessionAfter(sid, token)
	}
	log, err := h.svc.visitorLog(ctx, sid)
	if err != nil || len(log) != maxVisitorIDs {
		t.Fatalf("ids recorded = %d, %v; want the bound of %d", len(log), err, maxVisitorIDs)
	}
	h.sealPending()
	rec := h.serverRecord(sid, "storage.persistence-audit")
	others, _ := rec["otherFirstPartyIds"].([]any)
	if rec["firstPartyId"] != log[len(log)-1].ID || len(others) != maxVisitorIDs-1 {
		t.Errorf("the record = %v", rec)
	}
}

// An opt-in that fails is taken back: the session is not left in the dataset behind an error
// answer, whether the id could not be recorded or the bundle could not be resealed. Once the
// cause is gone, the opt-in succeeds.
func TestFailedOptInIsTakenBack(t *testing.T) {
	ctx := context.Background()
	check := func(t *testing.T, h *harness, sid string) {
		t.Helper()
		rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sid, `{"contribute":true}`)
		if rec.Code < 500 || len(rec.Result().Cookies()) != 0 {
			t.Fatalf("a failing opt-in = %d %s, cookies %v", rec.Code, rec.Body, rec.Result().Cookies())
		}
		if c, _ := h.st.Contribution(ctx, sid); c {
			t.Error("the session stayed in the dataset")
		}
		if until, _, _ := h.st.RetainUntil(ctx, sid); !until.Equal(h.now.Add(time.Hour)) {
			t.Errorf("retention after the failed opt-in = %s, want the visit's hour", until)
		}
		notes, _ := h.st.SessionNotes(ctx, sid)
		if kept, n := h.kept(notes[notePrefix]), notes[noteKept]; kept != 0 || n != "" || notes[notePrefix] == "" {
			t.Errorf("the failed opt-in reserved %d bytes, noted %q", kept, n)
		}
		if n, err := h.st.VisitorCount(ctx, sid); n != 0 || err != nil {
			t.Errorf("the session is filed under %d visitor ids, %v", n, err)
		}
	}
	t.Run("the id cannot be recorded", func(t *testing.T) {
		h := demoHarness(t)
		sid := h.visitBrowser(1)
		if err := h.st.SetSessionNotes(ctx, sid, map[string]string{noteVisitors: "not a list"}); err != nil {
			t.Fatal(err)
		}
		check(t, h, sid)
	})
	t.Run("the bundle cannot be resealed", func(t *testing.T) {
		h := demoHarness(t)
		sid := h.visitBrowser(1)
		segs, err := h.st.Segments(ctx, sid)
		if err != nil || len(segs) != 1 {
			t.Fatalf("segments = %v, %v", segs, err)
		}
		signals, err := h.st.Blobs().Get(ctx, segs[0].Signals)
		if err != nil {
			t.Fatal(err)
		}
		if err := h.st.Blobs().Delete(ctx, segs[0].Signals); err != nil { // the reseal reads it
			t.Fatal(err)
		}
		check(t, h, sid)
		if _, err := h.st.Blobs().Put(ctx, signals); err != nil {
			t.Fatal(err)
		}
		vid := optIn(h, sid, "")
		if c, _ := h.st.Contribution(ctx, sid); !c {
			t.Error("the opt-in after the repair did not hold")
		}
		// The failed attempt's id belonged to a cookie that was never set: the evidence names
		// only the id of the cookie the browser holds.
		rec := h.serverRecord(sid, "storage.persistence-audit")
		if _, others := rec["otherFirstPartyIds"]; rec["firstPartyId"] != visitorID(vid) || others {
			t.Errorf("the record after the repair = %v, want only the id of the cookie that was set", rec)
		}
	})
}

func TestFirstPartyRecord(t *testing.T) {
	id := func(v string) any { return map[string]any{"firstPartyId": v} }
	for name, tc := range map[string]struct {
		ids    []any
		last   any
		others []any
	}{
		"none":                 {nil, nil, nil},
		"one":                  {[]any{id("v_a")}, "v_a", nil},
		"two":                  {[]any{id("v_a"), id("v_b")}, "v_b", []any{"v_a"}},
		"back to the first":    {[]any{id("v_a"), id("v_b"), id("v_a")}, "v_a", []any{"v_b"}},
		"each other id once":   {[]any{id("v_a"), id("v_b"), id("v_a"), id("v_c")}, "v_c", []any{"v_a", "v_b"}},
		"an entry without one": {[]any{id("v_a"), map[string]any{}}, "v_a", nil},
	} {
		raw := firstPartyRecord(tc.ids)
		if tc.last == nil {
			if raw != nil {
				t.Errorf("%s: %v, want no record", name, raw)
			}
			continue
		}
		others, has := raw["otherFirstPartyIds"].([]any)
		if raw["firstPartyId"] != tc.last || has != (tc.others != nil) || !slices.Equal(others, tc.others) {
			t.Errorf("%s: %v, want %v and %v", name, raw, tc.last, tc.others)
		}
	}
}
