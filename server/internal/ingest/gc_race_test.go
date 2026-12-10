package ingest

import (
	"bytes"
	"context"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// hookBlobs runs hook once, in the middle of a collection after it read the live sessions: at the
// first Get after hook is armed (the collection reads a manifest), or with walkOnly at the first
// blob that Walk reports, after the walk took its view of the stored times.
type hookBlobs struct {
	store.Blobs
	walkOnly bool
	mu       sync.Mutex
	hook     func()
}

func (b *hookBlobs) arm(hook func()) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.hook = hook
}

func (b *hookBlobs) fire() {
	b.mu.Lock()
	hook := b.hook
	b.hook = nil
	b.mu.Unlock()
	if hook != nil {
		hook()
	}
}

func (b *hookBlobs) Get(ctx context.Context, digest string) ([]byte, error) {
	if !b.walkOnly {
		b.fire()
	}
	return b.Blobs.Get(ctx, digest)
}

func (b *hookBlobs) Walk(ctx context.Context, fn func(string, time.Time) error) error {
	return b.Blobs.Walk(ctx, func(d string, at time.Time) error {
		b.fire()
		return fn(d, at)
	})
}

// An analysis uploaded without anomaly items or index/uniqueness.json has no digest for them,
// and blob collection still runs on disk (review finding server-ingest-api-r3-1).
func TestCollectionWithAnAnalysisWithoutOptionalParts(t *testing.T) {
	dir := t.TempDir()
	h := newHarnessOver(t, nil, fsBlobsIn(t, dir))
	sid := h.visit(1)
	h.analyse(sid, map[string]string{"browserFP": "a"}, nil) // no index/anomalies.json part
	if a, ok, err := h.st.Analysis(context.Background(), sid); err != nil || !ok || a.Anomalies != "" {
		t.Fatalf("analysis = %+v, %v, %v", a, ok, err)
	}
	h.now = h.now.Add(3 * time.Hour)
	collectAll(t, h, dir) // fails when the collection stops before deleting anything
	if _, err := h.svc.RebuildBundle(context.Background(), sid); err != nil {
		t.Errorf("rebuild after the collection: %v", err)
	}
}

// A collection that read the live sessions before a new session was bound to an old connection,
// and before the connection's only other session was deleted, keeps the connection's captures
// (review finding server-ingest-api-2, concurrent case on disk).
func TestCollectionKeepsAConnectionBoundMeanwhile(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	var hb *hookBlobs
	h := newHarnessOver(t, nil, func(mem *store.MemoryBlobs, clock func() time.Time) store.Blobs {
		hb = &hookBlobs{Blobs: fsBlobsIn(t, dir)(mem, clock)}
		return hb
	})
	conn := h.openConn(0x0a0a)
	a := h.session()
	if _, stored, raw := h.collect(payload(a.SID, a.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}}), nil); stored.Status != "stored" {
		t.Fatalf("A's payload = %s", raw)
	}
	h.now = h.now.Add(90 * time.Minute) // the captures are past the grace period
	var b SessionResponse
	hb.arm(func() {
		b = h.session()
		if err := h.st.BindConn(ctx, conn, b.SID); err != nil {
			t.Errorf("bind B: %v", err)
		}
		if err := h.svc.DeleteSession(ctx, a.SID); err != nil {
			t.Errorf("delete A: %v", err)
		}
	})
	if _, err := h.svc.CollectBlobs(ctx); err != nil {
		t.Fatal(err)
	}
	if b.SID == "" {
		t.Fatal("the hook did not run")
	}
	if _, stored, raw := h.collect(payload(b.SID, b.Nonce, payloadOpts{payloadID: uuid(2), signals: []string{"env.navigator"}}), nil); stored.Status != "stored" {
		t.Fatalf("B's payload = %s", raw)
	}
	if n, err := h.svc.RebuildBundle(ctx, b.SID); err != nil || n != 1 {
		t.Fatalf("rebuild of B = %d, %v", n, err)
	}
	if err := bundle.ExportDir(ctx, h.manifest(b.SID), h.st.Blobs(), filepath.Join(t.TempDir(), "b")); err != nil {
		t.Errorf("export of B: %v", err)
	}
}

// A collection whose walk began before a new session declared an upload that is already stored
// keeps it (review finding server-ingest-api-2, concurrent case in memory).
func TestCollectionKeepsABlobDeclaredMeanwhile(t *testing.T) {
	ctx := context.Background()
	var hb *hookBlobs
	h := newHarnessOver(t, nil, func(mem *store.MemoryBlobs, _ func() time.Time) store.Blobs {
		hb = &hookBlobs{Blobs: mem, walkOnly: true}
		return hb
	})
	pcm := bytes.Repeat([]byte{0, 0, 0x80, 0x3f}, 64)
	digest, err := h.st.Blobs().Put(ctx, pcm) // stored by a session that is gone
	if err != nil {
		t.Fatal(err)
	}
	h.now = h.now.Add(3 * time.Hour)
	h.openConn(0x0a0a)
	b := h.session()
	ref := map[string]any{"ref": digest, "mediaType": "application/vnd.nunchi.pcm-f32le", "sha256": digest, "bytes": len(pcm), "encoding": "upload"}
	hb.arm(func() {
		if _, stored, raw := h.collect(payload(b.SID, b.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{ref}}), nil); stored.Status != "stored" {
			t.Errorf("B's payload = %s", raw)
		}
	})
	if _, err := h.svc.CollectBlobs(ctx); err != nil {
		t.Fatal(err)
	}
	if ok, _ := h.st.Blobs().Has(ctx, digest); !ok {
		t.Fatal("the blob that B declared was collected")
	}
	m := h.manifest(b.SID)
	if missing(m) != nil {
		t.Errorf("missingBlobs = %v", m.MissingBlobs)
	}
	if err := bundle.ExportDir(ctx, m, h.st.Blobs(), filepath.Join(t.TempDir(), "b")); err != nil {
		t.Errorf("export of B: %v", err)
	}
}
