package ingest

import (
	"bytes"
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// heldBody is a request body that blocks at its first Read until release is closed.
type heldBody struct {
	reading chan struct{}
	release chan struct{}
	data    *bytes.Reader
	once    sync.Once
}

func (b *heldBody) Read(p []byte) (int, error) {
	b.once.Do(func() { close(b.reading) })
	<-b.release
	return b.data.Read(p)
}

// An upload never deletes a blob. Blobs are shared by digest, so a refused upload that removed
// "what it brought" removed the copy that another request stored meanwhile, and a sealed bundle
// could no longer be exported (review finding cross-payload-path-2, second round).
func TestSlowUploadNeverDeletesASharedBlob(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	content := []byte("ABC")
	digest := store.Digest(content)
	// Payload 1 declares the blob as an upload of the wrong size.
	wrong := map[string]any{"ref": digest, "mediaType": "image/png", "sha256": digest, "bytes": 999, "encoding": "upload"}
	_, first, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{wrong}}), nil)
	if first.Status != "stored" {
		t.Fatalf("payload 1 = %s", raw)
	}
	// The upload starts and holds its body.
	body := &heldBody{reading: make(chan struct{}), release: make(chan struct{}), data: bytes.NewReader(content)}
	req := httptest.NewRequest(http.MethodPut, "/blobs/"+digest, body)
	req.ContentLength = -1
	req.Header.Set("Cookie", "nunchi_sid="+h.tokens[sess.SID])
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.mux.ServeHTTP(rec, req)
	}()
	<-body.reading
	// Meanwhile payload 2 brings the content inline, and the bundle that lists it is sealed.
	inline := map[string]any{"ref": digest, "mediaType": "image/png", "sha256": digest, "bytes": len(content), "encoding": "base64", "data": base64.StdEncoding.EncodeToString(content)}
	if _, second, raw := h.collect(payload(sess.SID, first.Nonce, payloadOpts{payloadID: uuid(2), blobs: []map[string]any{inline}}), nil); second.Status != "stored" {
		t.Fatalf("payload 2 = %s", raw)
	}
	if f, ok := fileEntry(h.manifest(sess.SID), "client/blobs/"+digest+".png"); !ok || f.Bytes != int64(len(content)) {
		t.Fatalf("the bundle does not list the blob: %+v", f)
	}
	close(body.release)
	<-done
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "size-mismatch") {
		t.Errorf("the upload of another size than declared = %d %s", rec.Code, rec.Body)
	}
	if ok, _ := h.st.Blobs().Has(ctx, digest); !ok {
		t.Fatal("the refused upload deleted the blob that the bundle lists")
	}
	if err := bundle.ExportDir(ctx, h.manifest(sess.SID), h.st.Blobs(), filepath.Join(t.TempDir(), "b")); err != nil {
		t.Errorf("export after the refused upload: %v", err)
	}
}

// An upload longer or shorter than its payload declared stores nothing, whatever it hashes to.
func TestUploadOfAnotherSizeStoresNothing(t *testing.T) {
	ctx := context.Background()
	content := bytes.Repeat([]byte{7}, 64)
	digest := store.Digest(content)
	for _, declared := range []int{len(content) - 1, len(content) + 1} {
		h := newHarness(t, nil)
		h.openConn(0x0a0a)
		sess := h.session()
		ref := map[string]any{"ref": digest, "mediaType": "application/octet-stream", "sha256": digest, "bytes": declared, "encoding": "upload"}
		if _, stored, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{ref}}), nil); stored.Status != "stored" {
			t.Fatalf("payload declaring %d bytes = %s", declared, raw)
		}
		if r := h.do(http.MethodPut, "/blobs/"+digest, content, h.cookie(sess.SID)); r.status != http.StatusBadRequest || !bytes.Contains(r.body, []byte("size-mismatch")) {
			t.Errorf("an upload of %d bytes declared as %d = %d %s", len(content), declared, r.status, r.body)
		}
		if ok, _ := h.st.Blobs().Has(ctx, digest); ok {
			t.Errorf("the upload declared as %d bytes was stored", declared)
		}
	}
}
