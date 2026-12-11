package ingest

import (
	"net/http"
	"net/url"
	"testing"
)

// Whoever follows the pending list with its cursor sees every bundle, also those that are sealed
// in the same tick of the clock, in whatever order their ids sort (analysis-worker-flow-2).
func TestPendingCursorPassesNoBundle(t *testing.T) {
	h := newHarness(t, nil) // its clock stands still
	admin := h.svc.AdminHandler("", false)
	after := ""
	for range 12 {
		h.openConn(0x0a0a)
		sess := h.session()
		var page struct {
			Items []pendingItem
			Next  string
		}
		decodeBody(t, adminCall(t, admin, http.MethodGet, "/admin/v1/analysis/pending?after="+url.QueryEscape(after), nil, ""), &page)
		if len(page.Items) != 1 || page.Items[0].SID != sess.SID {
			t.Fatalf("after the session %s was sealed the cursor leads to %+v", sess.SID, page.Items)
		}
		after = page.Next
	}
}
