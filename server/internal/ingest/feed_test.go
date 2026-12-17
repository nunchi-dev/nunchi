package ingest

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// feedOf lists the items of the bundle feed that name a session.
func (h *harness) feedOf(sid string) []store.FeedItem {
	h.t.Helper()
	items, _, err := h.st.Feed(context.Background(), "", 10_000)
	if err != nil {
		h.t.Fatal(err)
	}
	var out []store.FeedItem
	for _, it := range items {
		if it.SID == sid {
			out = append(out, it)
		}
	}
	return out
}

func feedTypes(items []store.FeedItem) (types []string) {
	for _, it := range items {
		t := it.Type
		if it.Contributes {
			t += "+"
		}
		types = append(types, t)
	}
	return types
}

// The bundle feed names only the sessions whose visitor opted in, now or before (issue #76): a
// visit that never did, as most do not, takes no room in it, neither with its seals nor with its
// deletion. One that opted in is named from its opt-in on: its seals, its opt-out, the seals after
// that, and its deletion, so that whoever follows the feed forgets it.
func TestFeedNamesContributedSessionsOnly(t *testing.T) {
	ctx := context.Background()
	h := demoHarness(t)
	brief := h.visitBrowser(1)
	if _, err := h.svc.RebuildBundle(ctx, brief); err != nil { // one more seal
		t.Fatal(err)
	}
	if rec := h.demoCall(http.MethodDelete, "/v1/report", brief, ""); rec.Code != http.StatusOK {
		t.Fatalf("the deletion = %d %s", rec.Code, rec.Body)
	}
	if items := h.feedOf(brief); len(items) != 0 {
		t.Errorf("the feed names a visit that was never contributed: %v", feedTypes(items))
	}

	kept := h.visitBrowser(2)
	if items := h.feedOf(kept); len(items) != 0 {
		t.Errorf("the feed names a visit before its opt-in: %v", feedTypes(items))
	}
	vid := optIn(h, kept, "")
	if _, err := h.svc.RebuildBundle(ctx, kept); err != nil {
		t.Fatal(err)
	}
	if rec := h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", kept, vid, `{"contribute":false}`); rec.Code != http.StatusOK {
		t.Fatalf("the opt-out = %d %s", rec.Code, rec.Body)
	}
	if _, err := h.svc.RebuildBundle(ctx, kept); err != nil {
		t.Fatal(err)
	}
	h.now = h.now.Add(2 * time.Hour) // the visit's hour, to which the opt-out brought it back, is over
	if n, err := h.svc.SweepRetention(ctx); n != 1 || err != nil {
		t.Fatalf("the sweep deleted %d, %v", n, err)
	}
	items := h.feedOf(kept)
	types := feedTypes(items)
	// The opt-in reseals the bundle, with the opt-in in it, and then has its own item.
	if len(types) < 4 || types[0] != "sealed+" || types[1] != "contribution+" || types[len(types)-1] != "deleted" {
		t.Fatalf("the feed names the contributed visit with %v", types)
	}
	var withdrawn bool
	for i, it := range items {
		if i > 0 && it.Seq <= items[i-1].Seq {
			t.Errorf("the items are out of order: %v", types)
		}
		if it.Type == store.FeedContribution && !it.Contributes {
			withdrawn = true
		} else if withdrawn && it.Contributes {
			t.Errorf("an item after the opt-out says it contributes: %v", types)
		}
	}
	if !withdrawn {
		t.Errorf("the feed has no item of the opt-out: %v", types)
	}
}

// A visitor who opts out and in again makes feed items each time, and counts none of the session
// again: what the session has counted by its first opt-in. So the opt-in after an opt-out counts
// the items among what its network keeps (againItems), and past the network's share it is refused
// like any opt-in. The feed thus keeps what the shares bound.
func TestChangingTheChoiceIsBounded(t *testing.T) {
	ctx := context.Background()
	const rounds = 3
	h, start, choose := keptHarness(t, leastHeld+rounds*againItems*feedItemBytes)
	sid := start("192.0.2.77:1", 0)
	rec := choose(sid, true)
	if rec.Code != http.StatusOK || len(rec.Result().Cookies()) != 1 {
		t.Fatalf("the first opt-in = %d %s", rec.Code, rec.Body)
	}
	vid := rec.Result().Cookies()[0].Value
	optIn := func() *httptest.ResponseRecorder {
		return h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", sid, vid, `{"contribute":true}`)
	}
	for i := range rounds {
		if rec := choose(sid, false); rec.Code != http.StatusOK {
			t.Fatalf("opt-out %d = %d %s", i, rec.Code, rec.Body)
		}
		if rec := optIn(); rec.Code != http.StatusOK {
			t.Fatalf("opt-in %d = %d %s", i, rec.Code, rec.Body)
		}
	}
	if got, want := h.kept("192.0.2.0/24"), h.svc.cfg.Rates.KeptPerPrefix; got != want {
		t.Errorf("the network keeps %d, want %d", got, want)
	}
	items := len(h.feedOf(sid))
	if items > 2+rounds*againItems {
		t.Errorf("the feed names the session %d times, more than its opt-ins count", items)
	}
	if rec := choose(sid, false); rec.Code != http.StatusOK {
		t.Fatalf("the last opt-out = %d %s", rec.Code, rec.Body)
	}
	opted := len(h.feedOf(sid))
	for range 5 {
		if rec := optIn(); rec.Code != http.StatusTooManyRequests {
			t.Fatalf("an opt-in past the share = %d %s", rec.Code, rec.Body)
		}
		if rec := choose(sid, false); rec.Code != http.StatusOK { // nothing to withdraw
			t.Fatalf("an opt-out of a session that is not contributed = %d %s", rec.Code, rec.Body)
		}
	}
	if now := len(h.feedOf(sid)); now != opted {
		t.Errorf("the refused opt-ins made %d feed items", now-opted)
	}
	if is, _ := h.st.Contribution(ctx, sid); is {
		t.Error("the session contributes after a refused opt-in")
	}
	// A month later the network has its share again.
	h.now = h.now.Add(30 * 24 * time.Hour)
	if rec := optIn(); rec.Code == http.StatusTooManyRequests {
		t.Errorf("an opt-in a month later = %d %s", rec.Code, rec.Body)
	}
}

// A contributed session whose retention ended a while before the sweep came is still deleted
// with an item: the state that says it was contributed lives as long as its evidence.
func TestALateSweepTellsTheFeed(t *testing.T) {
	ctx := context.Background()
	h := demoHarness(t)
	sid := h.visitBrowser(1)
	h.now = h.now.Add(30 * time.Second)
	optIn(h, sid, "")
	h.now = h.now.Add(30*24*time.Hour + 2*time.Minute)
	if n, err := h.svc.SweepRetention(ctx); n != 1 || err != nil {
		t.Fatalf("the sweep deleted %d, %v", n, err)
	}
	if types := feedTypes(h.feedOf(sid)); len(types) == 0 || types[len(types)-1] != "deleted" {
		t.Errorf("the feed names the session with %v", types)
	}
}
