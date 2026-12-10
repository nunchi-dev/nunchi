package ingest

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Regression tests for the second review round of the ingest service: what an unauthenticated
// payload costs, sessions sealed after a failed first seal, uploads proven by an open nonce,
// client signals kept as parts, the network storage budget and deletion racing POST /session.

// countingBlobs counts the lookups and reads of a blob store, and can refuse to store manifests.
type countingBlobs struct {
	store.Blobs
	lookups       atomic.Int64
	failManifests atomic.Bool
}

func (b *countingBlobs) Size(ctx context.Context, d string) (int64, bool, error) {
	b.lookups.Add(1)
	return b.Blobs.Size(ctx, d)
}

func (b *countingBlobs) Has(ctx context.Context, d string) (bool, error) {
	b.lookups.Add(1)
	return b.Blobs.Has(ctx, d)
}

func (b *countingBlobs) Get(ctx context.Context, d string) ([]byte, error) {
	b.lookups.Add(1)
	return b.Blobs.Get(ctx, d)
}

func (b *countingBlobs) Put(ctx context.Context, content []byte) (string, error) {
	if b.failManifests.Load() && bytes.Contains(content, []byte(`"bundleVersion"`)) {
		return "", errors.New("test: the blob store refuses manifests")
	}
	return b.Blobs.Put(ctx, content)
}

func countingHarness(t *testing.T, mutate func(*Config)) (*harness, *countingBlobs) {
	t.Helper()
	var cb *countingBlobs
	h := newHarnessOver(t, mutate, func(mem *store.MemoryBlobs, _ func() time.Time) store.Blobs {
		cb = &countingBlobs{Blobs: mem}
		return cb
	})
	return h, cb
}

// A payload with an invented session or nonce is refused before any blob is looked up, however
// many blobs it declares (server-ingest-api-r2-1); a real payload looks each digest up once.
func TestInventedNonceCostsNoBlobLookup(t *testing.T) {
	h, cb := countingHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	content := bytes.Repeat([]byte{9}, 4096)
	digest := store.Digest(content)
	if r := h.do(http.MethodPut, "/blobs/"+digest, content, h.cookie(sess.SID)); r.status != http.StatusCreated {
		t.Fatalf("upload = %d %s", r.status, r.body)
	}
	ref := map[string]any{"ref": digest, "mediaType": "application/octet-stream", "sha256": digest, "bytes": len(content), "encoding": "upload"}
	refs := make([]map[string]any, 128)
	for i := range refs {
		refs[i] = ref
	}
	forged := payload("s_inventedsession0000", "n_inventednonce00000", payloadOpts{payloadID: uuid(1), blobs: refs})
	cb.lookups.Store(0)
	if status, _, raw := h.collect(forged, nil); status != http.StatusForbidden || !strings.Contains(string(raw), "unknown-nonce") {
		t.Fatalf("forged payload = %d %s", status, raw)
	}
	if n := cb.lookups.Load(); n != 0 {
		t.Errorf("a forged payload made %d blob lookups", n)
	}
	h.now = h.now.Add(time.Minute)
	real := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(2), blobs: refs})
	cb.lookups.Store(0)
	if _, stored, raw := h.collect(real, nil); stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	// The declaration check looks the digest up once, and the seal reads what it always reads:
	// nothing grows with the number of listings.
	if n := cb.lookups.Load(); n >= 16 {
		t.Errorf("a payload listing one digest 128 times made %d blob lookups", n)
	}
	if _, ok := fileEntry(h.manifest(sess.SID), "client/blobs/"+digest+".bin"); !ok {
		t.Error("the declared upload is not in the bundle")
	}
}

// A session whose first seal failed keeps its stored payloads through blob collection, and the
// reseal sweep seals them (server-ingest-api-2).
func TestFailedFirstSealIsRetried(t *testing.T) {
	ctx := context.Background()
	h, cb := countingHarness(t, nil)
	sess := h.session() // no captured connection: nothing is sealed before the payload
	cb.failManifests.Store(true)
	if _, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}}), nil); stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	if _, ok, _ := h.st.BundleOf(ctx, sess.SID); ok {
		t.Fatal("the manifest was stored although the blob store refused it")
	}
	cb.failManifests.Store(false)
	h.now = h.now.Add(2 * time.Hour)
	if _, err := h.svc.CollectBlobs(ctx); err != nil {
		t.Fatal(err)
	}
	if n, err := h.svc.SweepReseals(ctx); err != nil || n != 1 {
		t.Fatalf("reseal sweep = %d, %v", n, err)
	}
	if m := h.manifest(sess.SID); len(m.Segments) != 1 {
		t.Fatalf("the retried seal holds %d segments", len(m.Segments))
	}
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Errorf("a later seal: %v", err)
	}
}

// An upload proven by an open nonce of the session (the follow-up nonce of the payload that
// declared it) reseals the bundle, so the declared blob enters it (server-ingest-api-r2-3).
func TestOpenNonceUploadReseals(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	content := bytes.Repeat([]byte{5}, 512)
	digest := store.Digest(content)
	ref := map[string]any{"ref": digest, "mediaType": "application/octet-stream", "sha256": digest, "bytes": len(content), "encoding": "upload"}
	_, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{ref}}), nil)
	if stored.Status != "stored" || stored.Nonce == "" {
		t.Fatalf("payload = %s", raw)
	}
	r := h.do(http.MethodPut, "/blobs/"+digest, content, map[string]string{"Nunchi-Sid": sess.SID, "Nunchi-Nonce": stored.Nonce})
	if r.status != http.StatusCreated {
		t.Fatalf("upload with the follow-up nonce = %d %s", r.status, r.body)
	}
	if _, ok := fileEntry(h.manifest(sess.SID), "client/blobs/"+digest+".bin"); !ok {
		t.Error("the declared blob uploaded with an open nonce is not in the bundle")
	}
}

// client/signals.jsonl is kept as the list of the segments' signal chunks: a reseal after each
// payload stores its chunk and a short list, not another copy of every earlier chunk
// (server-ingest-api-4). Blob collection keeps the parts of a kept list.
func TestClientSignalsAreKeptAsParts(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	h := newHarnessOver(t, nil, fsBlobsIn(t, dir))
	h.openConn(0x0a0a)
	sess := h.session()
	nonce := sess.Nonce
	for i := 1; i <= 3; i++ {
		_, stored, raw := h.collect(payload(sess.SID, nonce, payloadOpts{payloadID: uuid(i), signals: []string{"env.navigator", "env.screen"}}), nil)
		if stored.Status != "stored" {
			t.Fatalf("payload %d = %s", i, raw)
		}
		nonce = stored.Nonce
		h.now = h.now.Add(time.Minute)
	}
	f, ok := fileEntry(h.manifest(sess.SID), "client/signals.jsonl")
	if !ok {
		t.Fatal("no client/signals.jsonl")
	}
	parts, listed, err := h.st.Blobs().Parts(ctx, f.SHA256)
	segs, _ := h.st.Segments(ctx, sess.SID)
	if err != nil || !listed || len(parts) != 3 || len(segs) != 3 {
		t.Fatalf("parts = %v %v %v", parts, listed, err)
	}
	for i, seg := range segs {
		if parts[i] != seg.Signals {
			t.Errorf("part %d = %s, want segment %s's chunk", i, parts[i], seg.PayloadID)
		}
	}
	content, err := h.st.Blobs().Get(ctx, f.SHA256)
	if err != nil || int64(len(content)) != f.Bytes || store.Digest(content) != f.SHA256 {
		t.Fatalf("reading client/signals.jsonl: %d bytes, %v", len(content), err)
	}
	h.now = h.now.Add(3 * time.Hour)
	collectAll(t, h, dir)
	if again, err := h.st.Blobs().Get(ctx, f.SHA256); err != nil || !bytes.Equal(again, content) {
		t.Errorf("after collection: %v", err)
	}
}

// fsBlobsIn makes harnesses store blobs in dir on disk.
func fsBlobsIn(t *testing.T, dir string) func(*store.MemoryBlobs, func() time.Time) store.Blobs {
	return func(_ *store.MemoryBlobs, clock func() time.Time) store.Blobs {
		b, err := store.NewFSBlobs(dir)
		if err != nil {
			t.Fatal(err)
		}
		b.Now = clock // files are dated by the harness clock
		return b
	}
}

// collectAll runs blob collection over the blob files in dir as if every one of them were older
// than the grace period: FSBlobs dates them by their files, not by the harness clock. An orphan
// blob stored first must go, so the collection is shown to have run.
func collectAll(t *testing.T, h *harness, dir string) {
	t.Helper()
	ctx := context.Background()
	orphan, err := h.st.Blobs().Put(ctx, []byte("a blob that nothing references"))
	if err != nil {
		t.Fatal(err)
	}
	old := h.now.Add(-24 * time.Hour)
	err = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		return os.Chtimes(path, old, old)
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.CollectBlobs(ctx); err != nil {
		t.Fatal(err)
	}
	if ok, err := h.st.Blobs().Has(ctx, orphan); ok || err != nil {
		t.Fatalf("the orphan blob survived the collection: %v %v", ok, err)
	}
}

// One network can make the server store only so much per window, whatever number of sessions it
// opens (server-ingest-api-4).
func TestStoredBytesBudgetPerPrefix(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Rates = DefaultRates()
		c.Rates.StoredPerPrefix = 1
	})
	h.openConn(0x0a0a)
	first := h.session()
	body := payload(first.SID, first.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
	// Room for one such payload a window, on top of what the session's first reseal stored.
	notes, _ := h.st.SessionNotes(context.Background(), first.SID)
	used, _ := h.st.Used(context.Background(), "stored-prefix", notes[notePrefix], h.svc.cfg.Rates.StoredWindow)
	h.svc.cfg.Rates.StoredPerPrefix = used + h.storedSize(body) + 4096 // the record names the connection, too
	if _, stored, raw := h.collect(body, nil); stored.Status != "stored" {
		t.Fatalf("payload 1 = %s", raw)
	}
	second := h.session() // another session from the same network
	if status, _, raw := h.collect(payload(second.SID, second.Nonce, payloadOpts{payloadID: uuid(2), signals: []string{"env.navigator"}}), nil); status != http.StatusTooManyRequests {
		t.Fatalf("a payload past the network's budget = %d %s", status, raw)
	}
	r := h.do(http.MethodPut, "/blobs/"+store.Digest([]byte("x")), []byte("x"), h.cookie(second.SID))
	if r.status != http.StatusTooManyRequests {
		t.Errorf("an upload past the network's budget = %d %s", r.status, r.body)
	}
	// The budget runs per StoredWindow (an hour), and the answer says when the window ends.
	if after, err := strconv.Atoi(r.header.Get("Retry-After")); err != nil || after <= 60 || after > 3600 {
		t.Errorf("Retry-After = %q, want the rest of the hour", r.header.Get("Retry-After"))
	}
	h.now = h.now.Add(time.Minute)
	if status, _, raw := h.collect(payload(second.SID, second.Nonce, payloadOpts{payloadID: uuid(2), signals: []string{"env.navigator"}}), nil); status != http.StatusTooManyRequests {
		t.Fatalf("a payload a minute later = %d %s", status, raw)
	}
	h.now = h.now.Add(h.svc.cfg.Rates.StoredWindow)
	if _, stored, raw := h.collect(payload(second.SID, second.Nonce, payloadOpts{payloadID: uuid(2), signals: []string{"env.navigator"}}), nil); stored.Status != "stored" {
		t.Errorf("the next window = %s", raw)
	}
}

// A payload whose stored form is larger than a whole session is refused as too large, not as
// session-full: a new session could not take it either.
func TestPayloadLargerThanASession(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	body := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
	h.svc.cfg.Limits.MaxSessionBytes = h.countedSize(body) - 1
	if status, _, raw := h.collect(body, nil); status != http.StatusRequestEntityTooLarge || !strings.Contains(string(raw), "too-large") {
		t.Fatalf("payload = %d %s", status, raw)
	}
	if again := h.sessionAfter(sess.SID, ""); again.SID != sess.SID {
		t.Error("a payload too large for any session marked its session full")
	}
}

// POST /session never brings back a session that a DELETE removed while the request was on its
// way: the cookie's session is re-read under the session lock (server-ingest-api-7).
func TestDeletedSessionIsNotResumed(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	if err := h.svc.DeleteSession(ctx, sess.SID); err != nil {
		t.Fatal(err)
	}
	// The request found the session (sessionFromCookie) just before the deletion.
	nonce, entered, _, err := h.svc.enterSession(ctx, sess.SID, "", "", true)
	if err != nil || entered || nonce != "" {
		t.Fatalf("enterSession on a deleted session = %q %v %v", nonce, entered, err)
	}
	if _, ok, _ := h.st.Session(ctx, sess.SID); ok {
		t.Error("the deleted session was recreated")
	}
	if _, ok, _ := h.st.BundleOf(ctx, sess.SID); ok {
		t.Error("the deleted session was sealed again")
	}
}

// Payloads that arrive together reserve their room before they write: the session never holds
// more than its limit, and the refused ones store nothing.
func TestConcurrentPayloadsReserveRoom(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	const pages = 6
	bodies := make([][]byte, pages)
	for i := range bodies {
		bodies[i] = payload(sess.SID, h.nonce(sess.SID), payloadOpts{payloadID: uuid(i + 1), signals: []string{"env.navigator"}})
	}
	h.svc.cfg.Limits.MaxSessionBytes = 2*h.countedSize(bodies[0]) + 16 // room for two
	var wg sync.WaitGroup
	codes := make(chan int, pages)
	for _, body := range bodies {
		wg.Add(1)
		go func() {
			defer wg.Done()
			status, _, _ := h.collect(body, nil)
			codes <- status
		}()
	}
	wg.Wait()
	close(codes)
	stored := 0
	for c := range codes {
		if c == http.StatusOK {
			stored++
		}
	}
	segs, _ := h.st.Segments(ctx, sess.SID)
	var total int64
	for _, seg := range segs {
		total += seg.Bytes
	}
	if stored != 2 || len(segs) != 2 || total > h.svc.cfg.Limits.MaxSessionBytes {
		t.Errorf("stored %d payloads, %d segments, %d bytes; room for 2", stored, len(segs), total)
	}
}

// reserveRoom counts the room of payloads still on their way, and gives it back.
func TestReserveRoomCountsPayloadsOnTheirWay(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, nil)
	sess := h.session()
	h.svc.cfg.Limits.MaxSessionBytes = 1000
	give, err := h.svc.reserveRoom(ctx, sess.SID, 600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.reserveRoom(ctx, sess.SID, 600); !isSessionFull(err) {
		t.Fatalf("a second reservation past the limit: %v", err)
	}
	give()
	give() // giving back twice is harmless
	again, err := h.svc.reserveRoom(ctx, sess.SID, 600)
	if err != nil {
		t.Fatalf("after the room was given back: %v", err)
	}
	again()
	if len(h.svc.reserved) != 0 {
		t.Errorf("reservations left: %v", h.svc.reserved)
	}
}

// After a restart with in-memory state, blob collection keeps the parts of the bundles the on-disk
// index retains: client/signals.jsonl is a parts list on disk, and its parts are not session
// inputs the new state knows of.
func TestCollectionKeepsPartsOfIndexedBundles(t *testing.T) {
	ctx := context.Background()
	index, dir := t.TempDir(), t.TempDir()
	h := newHarnessOver(t, func(c *Config) { c.IndexDir = index }, fsBlobsIn(t, dir))
	h.openConn(0x0a0a)
	sess := h.session()
	nonce := sess.Nonce
	for i, signal := range []string{"env.navigator", "env.screen"} { // two parts: one alone is stored whole
		_, stored, raw := h.collect(payload(sess.SID, nonce, payloadOpts{payloadID: uuid(i + 1), signals: []string{signal}}), nil)
		if stored.Status != "stored" {
			t.Fatalf("payload %d = %s", i+1, raw)
		}
		nonce = stored.Nonce
	}
	digest, _, err := h.st.BundleOf(ctx, sess.SID)
	if err != nil {
		t.Fatal(err)
	}
	h.now = h.now.Add(10 * time.Minute)
	restarted := newHarnessOver(t, func(c *Config) { c.IndexDir = index }, fsBlobsIn(t, dir))
	restarted.now = h.now.Add(3 * time.Hour) // past the new state's grace
	collectAll(t, restarted, dir)
	m, err := restarted.svc.manifestAt(ctx, digest)
	if err != nil {
		t.Fatal(err)
	}
	f, ok := fileEntry(m, "client/signals.jsonl")
	if !ok {
		t.Fatal("no client/signals.jsonl")
	}
	if parts, listed, err := restarted.st.Blobs().Parts(ctx, f.SHA256); err != nil || !listed || len(parts) != 2 {
		t.Fatalf("client/signals.jsonl is not kept as two parts: %v %v %v", parts, listed, err)
	}
	if _, err := restarted.st.Blobs().Get(ctx, f.SHA256); err != nil {
		t.Errorf("client/signals.jsonl of a retained bundle after collection: %v", err)
	}
}

// The report calls a TLS connection whose ClientHello could not be parsed by that name, not a
// cleartext connection (server-ingest-api-r2-6).
func TestReportNamesAnUnparsedClientHello(t *testing.T) {
	ctx := context.Background()
	h := demoHarness(t)
	id := store.NewID("c")
	if err := h.st.OpenConn(ctx, store.Conn{ID: id, Transport: "tcp", Listener: "tls", Local: "198.51.100.1:443", Remote: "192.0.2.10:51000", AcceptedAt: h.now}); err != nil {
		t.Fatal(err)
	}
	h.capture(id, store.CaptureTLSRecords, []byte{0x16, 0x03, 0x01, 0x00, 0x04, 0x01, 0x00, 0x00, 0x00}, nil)
	h.connID = id
	sess := h.session()
	if _, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}}), nil); stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	detail, _ := at(h.report(sess.SID), "network", "tls", "detail").(string)
	if !strings.Contains(detail, "could not be parsed") {
		t.Errorf("network.tls detail = %q", detail)
	}
}
