package ingest

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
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
