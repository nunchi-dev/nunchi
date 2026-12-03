package ingest

import (
	"bytes"
	"context"
	"encoding/base64"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// uploadRef declares content with encoding "upload".
func uploadRef(content []byte, mediaType string) map[string]any {
	d := store.Digest(content)
	return map[string]any{"ref": d, "mediaType": mediaType, "sha256": d, "bytes": len(content), "encoding": "upload"}
}

// blobFiles returns the client blob digests a manifest lists as files, sorted.
func blobFiles(m *contract.BundleManifest) []string {
	var out []string
	for _, f := range m.Files {
		if strings.HasPrefix(f.Path, "client/blobs/") {
			out = append(out, f.SHA256)
		}
	}
	slices.Sort(out)
	return out
}

// missing returns a manifest's missingBlobs as "digest:reason".
func missing(m *contract.BundleManifest) []string {
	var out []string
	for _, mb := range m.MissingBlobs {
		out = append(out, mb.SHA256+":"+mb.Reason)
	}
	return out
}

// A payload may arrive before the uploads it declares. The bundle lists each declared blob it does
// not hold in missingBlobs; an upload while the payload's window runs moves it into the files, a
// refused one makes it rejected, and once the window ends the list is final. A later payload that
// declares the blob again opens a window of its own (blob-upload-gap).
func TestLateUploadsWithinTheWindow(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	cookie := h.cookie(sess.SID)
	pcm := bytes.Repeat([]byte{0, 0, 0x80, 0x3f}, 64)
	png := []byte("\x89PNG a canvas that is never uploaded right")
	dPCM, dPNG := store.Digest(pcm), store.Digest(png)
	_, first, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{
		uploadRef(pcm, "application/vnd.nunchi.pcm-f32le"), uploadRef(png, "image/png"),
	}}), nil)
	if first.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	m := h.manifest(sess.SID)
	want := []string{dPCM + ":not-received", dPNG + ":not-received"}
	slices.Sort(want)
	if got := missing(m); !slices.Equal(got, want) || len(blobFiles(m)) != 0 {
		t.Fatalf("before the uploads: missing %v, files %v; want missing %v", got, blobFiles(m), want)
	}
	for _, mb := range m.MissingBlobs {
		if mb.SHA256 == dPNG && (mb.Bytes != int64(len(png)) || mb.MediaType != "image/png") {
			t.Errorf("the entry does not describe the declaration: %+v", mb)
		}
	}
	notReceived, err := AnalysisInputs(m)
	if err != nil {
		t.Fatal(err)
	}

	// In the window: the upload enters the bundle, a refused one makes its blob rejected.
	h.now = h.now.Add(5 * time.Minute)
	if r := h.do(http.MethodPut, "/blobs/"+dPCM, pcm, cookie); r.status != http.StatusCreated {
		t.Fatalf("upload in the window = %d %s", r.status, r.body)
	}
	if r := h.do(http.MethodPut, "/blobs/"+dPNG, append(slices.Clone(png), 0), cookie); r.status != http.StatusBadRequest {
		t.Fatalf("upload of another size = %d %s", r.status, r.body)
	}
	h.sealPending() // the second upload in a minute is sealed by the sweep
	m = h.manifest(sess.SID)
	if got := missing(m); !slices.Equal(got, []string{dPNG + ":rejected"}) || !slices.Equal(blobFiles(m), []string{dPCM}) {
		t.Fatalf("after the uploads: missing %v, files %v", got, blobFiles(m))
	}
	if rejected, _ := AnalysisInputs(m); rejected == notReceived {
		t.Error("the analysis inputs did not change with the missing blobs")
	}

	// After the window the list is final: the right bytes are refused and the bundle stays.
	h.now = h.now.Add(5*time.Minute + time.Second)
	sealed, _, _ := h.st.BundleOf(ctx, sess.SID)
	if r := h.do(http.MethodPut, "/blobs/"+dPNG, png, cookie); r.status != http.StatusGone || !bytes.Contains(r.body, []byte("upload-closed")) {
		t.Fatalf("upload after the window = %d %s", r.status, r.body)
	}
	if now, _, _ := h.st.BundleOf(ctx, sess.SID); now != sealed {
		t.Error("an upload after the window changed the bundle")
	}
	// A blob the bundle holds may be sent again, and one no payload declares may come ahead of
	// its payload.
	if r := h.do(http.MethodPut, "/blobs/"+dPCM, pcm, cookie); r.status != http.StatusOK {
		t.Errorf("a held blob sent again = %d %s", r.status, r.body)
	}
	ahead := []byte("a blob for the next payload")
	if r := h.do(http.MethodPut, "/blobs/"+store.Digest(ahead), ahead, cookie); r.status != http.StatusCreated {
		t.Errorf("an upload ahead of its payload = %d %s", r.status, r.body)
	}

	// A later payload that declares the rejected blob opens a window of its own; the blob sent
	// ahead of it is received with it.
	if status, _, raw := h.collect(payload(sess.SID, first.Nonce, payloadOpts{payloadID: uuid(2), mode: "delta", blobs: []map[string]any{
		uploadRef(png, "image/png"), uploadRef(ahead, "application/octet-stream"),
	}}), nil); status != http.StatusOK {
		t.Fatalf("second payload = %d %s", status, raw)
	}
	if r := h.do(http.MethodPut, "/blobs/"+dPNG, png, cookie); r.status != http.StatusCreated {
		t.Fatalf("upload in the second payload's window = %d %s", r.status, r.body)
	}
	h.sealPending()
	m = h.manifest(sess.SID)
	all := []string{dPCM, dPNG, store.Digest(ahead)}
	slices.Sort(all)
	if len(m.MissingBlobs) != 0 || !slices.Equal(blobFiles(m), all) {
		t.Errorf("after the second payload: missing %v, files %v", missing(m), blobFiles(m))
	}
}

// A consumed nonce, which the bundle names, proves only late uploads for its own payload, and
// only while that payload's window runs.
func TestUsedNonceUploadsOnlyInItsPayloadWindow(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	a, b := []byte("first declared blob"), []byte("blob both payloads declare")
	_, first, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{
		uploadRef(a, "application/octet-stream"), uploadRef(b, "application/octet-stream"),
	}}), nil)
	if first.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	h.now = h.now.Add(8 * time.Minute)
	_, second, raw := h.collect(payload(sess.SID, first.Nonce, payloadOpts{payloadID: uuid(2), mode: "delta", blobs: []map[string]any{
		uploadRef(b, "application/octet-stream"),
	}}), nil)
	if second.Status != "stored" {
		t.Fatalf("second payload = %s", raw)
	}
	h.now = h.now.Add(3 * time.Minute) // the first payload's window is over, the second's runs
	firstProof := map[string]string{"Nunchi-Sid": sess.SID, "Nunchi-Nonce": sess.Nonce}
	secondProof := map[string]string{"Nunchi-Sid": sess.SID, "Nunchi-Nonce": first.Nonce}
	if r := h.do(http.MethodPut, "/blobs/"+store.Digest(b), b, firstProof); r.status != http.StatusGone {
		t.Errorf("the first payload's nonce after its window = %d %s", r.status, r.body)
	}
	if r := h.do(http.MethodPut, "/blobs/"+store.Digest(a), a, secondProof); r.status != http.StatusForbidden {
		t.Errorf("the second payload's nonce for a blob it did not declare = %d %s", r.status, r.body)
	}
	if r := h.do(http.MethodPut, "/blobs/"+store.Digest(a), a, h.cookie(sess.SID)); r.status != http.StatusGone {
		t.Errorf("the cookie for a blob whose only window is over = %d %s", r.status, r.body)
	}
	if r := h.do(http.MethodPut, "/blobs/"+store.Digest(b), b, secondProof); r.status != http.StatusCreated {
		t.Errorf("the second payload's nonce in its window = %d %s", r.status, r.body)
	}
	m := h.manifest(sess.SID)
	if got := missing(m); !slices.Equal(got, []string{store.Digest(a) + ":not-received"}) || !slices.Equal(blobFiles(m), []string{store.Digest(b)}) {
		t.Errorf("missing %v, files %v", got, blobFiles(m))
	}
}

// A blob stored while a declaring payload's window runs is received even when no upload recorded
// it (an upload that raced the payload's acceptance); one stored after the window, such as the
// same bytes uploaded by another session, is not. A blob declared inline by another payload is
// held whatever its upload did.
func TestSealCountsBlobsStoredInTheWindow(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	raced, late, inline := []byte("stored by a racing upload"), []byte("stored after the window"), []byte("declared inline later")
	_, first, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: []map[string]any{
		uploadRef(raced, "application/octet-stream"), uploadRef(late, "application/octet-stream"), uploadRef(inline, "application/octet-stream"),
	}}), nil)
	if first.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}
	if _, err := h.st.Blobs().Put(ctx, raced); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Fatal(err)
	}
	h.now = h.now.Add(UploadWindow + time.Second)
	if _, err := h.st.Blobs().Put(ctx, late); err != nil {
		t.Fatal(err)
	}
	d := store.Digest(inline)
	ref := map[string]any{"ref": d, "mediaType": "application/octet-stream", "sha256": d, "bytes": len(inline), "encoding": "base64", "data": base64.StdEncoding.EncodeToString(inline)}
	if status, _, raw := h.collect(payload(sess.SID, first.Nonce, payloadOpts{payloadID: uuid(2), mode: "delta", blobs: []map[string]any{ref}}), nil); status != http.StatusOK {
		t.Fatalf("second payload = %d %s", status, raw)
	}
	m := h.manifest(sess.SID)
	held := []string{store.Digest(raced), d}
	slices.Sort(held)
	if got := missing(m); !slices.Equal(got, []string{store.Digest(late) + ":not-received"}) || !slices.Equal(blobFiles(m), held) {
		t.Errorf("missing %v, files %v; want files %v", got, blobFiles(m), held)
	}
}
