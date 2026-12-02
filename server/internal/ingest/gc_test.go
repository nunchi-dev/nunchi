package ingest

import (
	"context"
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
	if err := h.svc.setContribution(ctx, sess.SID, true); err != nil {
		t.Fatalf("opt-in after collection: %v", err)
	}
}
