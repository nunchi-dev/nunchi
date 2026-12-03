package ingest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// After a restart with the default in-memory state, blob collection keeps every bundle the
// on-disk index retains, and collects nothing until the new state is older than the grace period
// (review finding server-ingest-api-1).
func TestCollectionSurvivesARestart(t *testing.T) {
	index := t.TempDir()
	h := newHarness(t, func(c *Config) { c.IndexDir = index })
	ctx := context.Background()
	sid := h.visit(1)
	digest, _, err := h.st.BundleOf(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}

	// The process restarts: a fresh in-memory backend over the same blob store and index.
	h.now = h.now.Add(10 * time.Minute)
	clock := func() time.Time { return h.now }
	st := store.New(store.NewMemoryBackend(clock), h.st.Blobs(), store.Options{Now: clock})
	svc, err := New(Config{Origin: "lab", Server: contract.Build{Version: "0.0.0-test", BuildHash: "test"}, Signer: h.signer, Now: clock, IndexDir: index}, st)
	if err != nil {
		t.Fatal(err)
	}
	exports := func() error {
		m, err := svc.manifestAt(ctx, digest)
		if err != nil {
			return err
		}
		return bundle.ExportDir(ctx, m, st.Blobs(), filepath.Join(t.TempDir(), "b"))
	}
	h.now = h.now.Add(30 * time.Minute) // the blobs are past their grace, the new state is not
	if n, err := svc.CollectBlobs(ctx); err != nil || n != 0 {
		t.Fatalf("collection right after the restart = %d, %v", n, err)
	}
	h.now = h.now.Add(2 * time.Hour)
	if _, err := svc.CollectBlobs(ctx); err != nil {
		t.Fatal(err)
	}
	if err := exports(); err != nil {
		t.Fatalf("a retained bundle lost files after the restart: %v", err)
	}

	// Once its retention ends, the index entry and the blobs go.
	h.now = h.now.Add(31 * 24 * time.Hour)
	if n, err := svc.CollectBlobs(ctx); err != nil || n == 0 {
		t.Fatalf("collection after the retention = %d, %v", n, err)
	}
	if _, err := os.Stat(filepath.Join(index, store.SafeName(sid))); !os.IsNotExist(err) {
		t.Errorf("the index entry outlived the retention: %v", err)
	}
	if err := exports(); err == nil {
		t.Error("the bundle outlived its retention")
	}
}

// Blob collection keeps what a rebuild re-reads besides the manifest files: per-segment signal
// chunks and raw SYN captures (review finding server-ingest-api-2).
func TestRebuildAfterCollection(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	h.openConn(0x0a0a) // with a SYN capture
	sess := h.session()
	_, first, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}}), nil)
	if first.Nonce == "" {
		t.Fatalf("first payload: %s", raw)
	}
	if status, _, raw := h.collect(payload(sess.SID, first.Nonce, payloadOpts{payloadID: uuid(2), mode: "delta", signals: []string{"env.screen"}}), nil); status != http.StatusOK {
		t.Fatalf("second payload = %d %s", status, raw)
	}
	h.now = h.now.Add(3 * time.Hour)
	if _, err := h.svc.CollectBlobs(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Fatalf("rebuild after collection: %v", err)
	}
	if err := h.svc.setContribution(ctx, sess.SID, true, ""); err != nil {
		t.Fatalf("opt-in after collection: %v", err)
	}
}

// An uploaded blob's size must match its payload's declaration, in either order, and the manifest
// lists the size of what is stored, so a wrong declaration never makes the bundle unexportable
// (review finding cross-payload-path-2).
func TestUploadSizeMatchesItsDeclaration(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	cookie := h.cookie(sess.SID)
	pcm := bytes.Repeat([]byte{0, 0, 0x80, 0x3f}, 64)
	digest := store.Digest(pcm)
	ref := func(size int) map[string]any {
		return map[string]any{"ref": digest, "mediaType": "application/vnd.nunchi.pcm-f32le", "sha256": digest, "bytes": size, "encoding": "upload"}
	}
	// One payload, one digest, two sizes.
	if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{ref(len(pcm)), ref(len(pcm) + 1)}}), nil); status != http.StatusBadRequest {
		t.Errorf("a digest listed with two sizes = %d %s", status, raw)
	}
	// A declaration that disagrees with the upload: the upload is refused.
	_, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(2), blobs: []map[string]any{ref(len(pcm) + 10)}}), nil)
	if stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	if r := h.do(http.MethodPut, "/blobs/"+digest, pcm, cookie); r.status != http.StatusBadRequest || !bytes.Contains(r.body, []byte("size-mismatch")) {
		t.Errorf("upload of another size = %d %s", r.status, r.body)
	}
	if ok, _ := h.st.Blobs().Has(ctx, digest); ok {
		t.Error("the refused upload was kept")
	}
	if err := bundle.ExportDir(ctx, h.manifest(sess.SID), h.st.Blobs(), filepath.Join(t.TempDir(), "b")); err != nil {
		t.Errorf("export: %v", err)
	}
	// Uploaded first, declared later with the wrong size: the payload is refused.
	other := bytes.Repeat([]byte{1, 2, 3, 4}, 32)
	if r := h.do(http.MethodPut, "/blobs/"+store.Digest(other), other, cookie); r.status != http.StatusCreated {
		t.Fatalf("upload = %d %s", r.status, r.body)
	}
	late := map[string]any{"ref": store.Digest(other), "mediaType": "application/octet-stream", "sha256": store.Digest(other), "bytes": len(other) + 3, "encoding": "upload"}
	if status, _, raw := h.collect(payload(sess.SID, stored.Nonce, payloadOpts{payloadID: uuid(3), blobs: []map[string]any{late}}), nil); status != http.StatusBadRequest {
		t.Errorf("a declaration that disagrees with the stored upload = %d %s", status, raw)
	}
}

// DELETE and the retention sweep win against writes that were in flight: a payload claimed before
// a DELETE is not stored after it, a late connection does not resurrect the bundle, and an opt-in
// that lands between the sweep's read and its delete keeps the session (review finding
// server-ingest-api-7).
func TestDeletionWinsAgainstInFlightWrites(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	body := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
	if c, err := h.st.ClaimPayload(ctx, sess.SID, uuid(1), sess.Nonce, true); err != nil || c != store.Claimed {
		t.Fatalf("claim: %v %v", c, err)
	}
	if err := h.svc.DeleteSession(ctx, sess.SID); err != nil { // the visitor deletes meanwhile
		t.Fatal(err)
	}
	var p contract.CollectPayload
	if err := json.Unmarshal(body, &p); err != nil {
		t.Fatal(err)
	}
	pp, err := h.svc.preparePayload(ctx, &p, body, h.now)
	if err != nil {
		t.Fatal(err)
	}
	if _, next, err := h.svc.acceptClaimed(ctx, &p, pp, false); !errors.Is(err, errNoSession) || next != "" {
		t.Errorf("a payload stored after DELETE: %q, %v", next, err)
	}
	id := h.openConn(0x5a5a) // an upload's connection, bound late
	_ = h.st.BindConn(ctx, id, sess.SID)
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := h.st.BundleOf(ctx, sess.SID); ok {
		t.Error("a deleted session's bundle came back")
	}
	items, _, _ := h.st.Feed(ctx, "", 1000)
	if last := items[len(items)-1]; last.SID != sess.SID || last.Type != store.FeedDeleted {
		t.Errorf("the feed ends with %+v, not the tombstone", last)
	}

	// The sweep reads a retention that ended; an opt-in extends it before the delete.
	other := h.session()
	if err := h.st.ScheduleRetention(ctx, other.SID, h.now.Add(-time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := h.st.ScheduleRetention(ctx, other.SID, h.now.Add(30*24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if gone, err := h.svc.deleteIfDue(ctx, other.SID, h.now); gone || err != nil {
		t.Errorf("an opted-in session was deleted: %v %v", gone, err)
	}
	if _, ok, _ := h.st.Session(ctx, other.SID); !ok {
		t.Error("the session is gone")
	}
}
