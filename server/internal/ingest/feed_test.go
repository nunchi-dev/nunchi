package ingest

import (
	"context"
	"net/http"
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
