package ingest

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

func visitorHarness(t *testing.T) *harness {
	return newHarness(t, func(c *Config) { c.Origin, c.Env = "visitor", nil })
}

// visit opens a session with one stored payload and returns its public id.
func (h *harness) visit(n int) string {
	h.t.Helper()
	h.openConn(0x0a0a)
	sess := h.session()
	if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(n), signals: []string{"env.navigator"}}), nil); status != http.StatusOK {
		h.t.Fatalf("collect = %d %s", status, raw)
	}
	return sess.SID
}

func TestRetentionSweep(t *testing.T) {
	h := visitorHarness(t)
	ctx := context.Background()
	start := h.now
	brief := h.visit(1)
	kept := h.visit(2)
	if err := h.st.SetContribution(ctx, kept, true); err != nil {
		t.Fatal(err)
	}
	// The visitor of the brief visit opted in and out, so that the feed names it (AppendFeed): its
	// retention is the visit's hour all the same.
	if err := h.st.SetContribution(ctx, brief, false); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.RebuildBundle(ctx, kept); err != nil {
		t.Fatal(err)
	}
	if got := h.manifest(brief).RetainUntil; got != formatTime(start.Add(time.Hour)) {
		t.Errorf("visit retainUntil = %s", got)
	}
	if got := h.manifest(kept).RetainUntil; got != formatTime(start.Add(30*24*time.Hour)) {
		t.Errorf("contributed retainUntil = %s", got)
	}

	h.now = start.Add(30 * time.Minute)
	if n, err := h.svc.SweepRetention(ctx); err != nil || n != 0 {
		t.Fatalf("sweep before the hour = %d, %v", n, err)
	}
	h.now = start.Add(61 * time.Minute)
	if n, err := h.svc.SweepRetention(ctx); err != nil || n != 1 {
		t.Fatalf("sweep after the hour = %d, %v", n, err)
	}
	if _, ok, _ := h.st.BundleOf(ctx, brief); ok {
		t.Error("the visit's bundle survived its hour")
	}
	if _, ok, _ := h.st.Session(ctx, brief); ok {
		t.Error("the visit's session survived its hour")
	}
	if _, ok, _ := h.st.TokenSession(ctx, h.tokens[brief]); ok {
		t.Error("the visit's cookie token survived")
	}
	if _, ok, _ := h.st.BundleOf(ctx, kept); !ok {
		t.Error("a contributed bundle was deleted after an hour")
	}
	items, _, _ := h.st.Feed(ctx, "", 1000)
	last := items[len(items)-1]
	if last.Type != store.FeedDeleted || last.SID != brief || last.Manifest != nil {
		t.Errorf("last feed item = %+v", last)
	}
	pending, _ := h.st.PendingAnalyses(ctx)
	for _, p := range pending {
		if p.SID == brief {
			t.Error("a deleted session is still pending analysis")
		}
	}
	// The public endpoint no longer knows the cookie: a new session starts.
	if r := h.do(http.MethodPost, "/session", nil, h.cookie(brief)); strings.Contains(string(r.body), brief) {
		t.Error("the deleted session was resumed")
	}

	// Withdrawing the contribution brings the end back to the visit's hour, long past: the next sweep
	// deletes it.
	_ = h.st.SetContribution(ctx, kept, false)
	if _, err := h.svc.RebuildBundle(ctx, kept); err != nil {
		t.Fatal(err)
	}
	if n, err := h.svc.SweepRetention(ctx); err != nil || n != 1 {
		t.Fatalf("sweep after the withdrawal = %d, %v", n, err)
	}
	if _, ok, _ := h.st.BundleOf(ctx, kept); ok {
		t.Error("the withdrawn bundle survived")
	}
}

func TestCollectBlobs(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	start := h.now
	gone := h.visit(1)
	h.now = h.now.Add(time.Second)
	live := h.visit(2)
	orphan, _ := h.st.Blobs().Put(ctx, []byte("an upload no payload references"))
	goneManifest := h.manifest(gone)
	payloadFile, _ := fileEntry(goneManifest, "client/payloads/"+uuid(1)+".json")

	// Within the grace period nothing goes, referenced or not.
	h.now = start.Add(30 * time.Minute)
	if n, err := h.svc.CollectBlobs(ctx); err != nil || n != 0 {
		t.Fatalf("collection within the grace period = %d, %v", n, err)
	}
	// After it, unreferenced blobs go: the orphan upload and superseded manifests.
	h.now = start.Add(2 * time.Hour)
	if n, err := h.svc.CollectBlobs(ctx); err != nil || n == 0 {
		t.Fatalf("collection after the grace period = %d, %v", n, err)
	}
	if ok, _ := h.st.Blobs().Has(ctx, orphan); ok {
		t.Error("an unreferenced upload survived")
	}
	exports := func(sid string) error {
		return bundle.ExportDir(ctx, h.manifest(sid), h.st.Blobs(), t.TempDir()+"/b")
	}
	for _, sid := range []string{gone, live} {
		if err := exports(sid); err != nil {
			t.Errorf("a kept bundle lost files: %v", err)
		}
	}

	// A deleted session's own blobs go; those another bundle shares stay.
	if err := h.svc.DeleteSession(ctx, gone); err != nil {
		t.Fatal(err)
	}
	h.now = start.Add(4 * time.Hour)
	if n, err := h.svc.CollectBlobs(ctx); err != nil || n == 0 {
		t.Fatalf("collection after the deletion = %d, %v", n, err)
	}
	if ok, _ := h.st.Blobs().Has(ctx, payloadFile.SHA256); ok {
		t.Error("the deleted session's payload envelope survived")
	}
	if err := exports(live); err != nil {
		t.Errorf("the live bundle lost a shared file: %v", err)
	}
	m := h.manifest(live)
	if _, err := bundle.ReadDir(func() string {
		dir := t.TempDir() + "/verify"
		_ = bundle.ExportDir(ctx, m, h.st.Blobs(), dir)
		return dir
	}(), h.signer.Public()); err != nil {
		t.Errorf("the live bundle no longer verifies: %v", err)
	}
}
