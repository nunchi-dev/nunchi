package ingest

import (
	"context"
	"errors"
	"io"
	"net/http"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// handleBlob stores a blob sent with encoding "upload" (PUT /blobs/{sha256}). The body is the raw
// content; it is accepted only when its SHA-256 matches the path. The request proves its session
// with the session cookie or, when the cookie cannot be sent (an API on another site), with
// Nunchi-Sid and a Nunchi-Nonce (blobProof). Only the cookie binds the request's connection to the
// session; a nonce-only upload adds no connection, so nothing read from a bundle adds evidence.
func (s *Service) handleBlob(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	digest := r.PathValue("sha256")
	if !store.ValidDigest(digest) {
		s.respondErr(w, r, fail(http.StatusBadRequest, "bad-digest", "the path must be a lowercase hex SHA-256"))
		return
	}
	// A replayed upload (replay mode, loopback, X-Nunchi-Replay) proves its session like any other
	// and binds nothing; outside replay mode the header is answered 403.
	replay, _, err := s.replayRequest(r)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	sid, _, err := s.sessionFromCookie(r)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	byCookie, declared := sid != "", false
	if hsid, hnonce := r.Header.Get("Nunchi-Sid"), r.Header.Get("Nunchi-Nonce"); !byCookie && idRE.MatchString(hsid) && idRE.MatchString(hnonce) {
		ok, decl, err := s.blobProof(ctx, hsid, hnonce, digest)
		if err != nil {
			s.respondErr(w, r, err)
			return
		}
		if ok {
			sid, declared = hsid, decl
		}
	}
	if sid == "" {
		s.respondErr(w, r, fail(http.StatusForbidden, "no-session", "blob uploads need the session cookie, or Nunchi-Sid with a Nunchi-Nonce that is unused or was used by the payload declaring this blob"))
		return
	}
	if _, ok, err := s.st.Session(ctx, sid); err != nil {
		s.respondErr(w, r, err)
		return
	} else if !ok {
		s.respondErr(w, r, fail(http.StatusForbidden, "no-session", "unknown session"))
		return
	}
	if !replay && !s.allow(ctx, "blob-session", sid, s.cfg.Rates.BlobPerSession) {
		s.respondErr(w, r, fail(http.StatusTooManyRequests, "rate-limited", "too many blob uploads for this session"))
		return
	}
	if r.ContentLength > s.cfg.Limits.MaxUploadBlob {
		s.respondErr(w, r, fail(http.StatusRequestEntityTooLarge, "too-large", "blob exceeds %d bytes", s.cfg.Limits.MaxUploadBlob))
		return
	}
	// The network's storage budget is charged before the body is read: with the length the
	// request announces, or the largest upload when it announces none.
	charge := r.ContentLength
	if charge < 0 {
		charge = s.cfg.Limits.MaxUploadBlob
	}
	if !replay {
		if err := s.chargeStored(ctx, r, charge); err != nil {
			s.respondErr(w, r, err)
			return
		}
	}
	want, declaredSize, err := s.declaredSize(ctx, sid, digest)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	_, existed, err := s.st.Blobs().Size(ctx, digest) // a metadata lookup: it never reads the blob
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	// The body is read and stored even when the digest is known: storing checks the content
	// against its digest and rewrites a damaged copy. A declared size is checked while the body
	// is read, before anything is stored: an upload of another size stores nothing. Nothing is
	// ever deleted here, because blobs are shared by digest: another request may have stored the
	// same content meanwhile, and a sealed bundle may list it.
	body := io.Reader(http.MaxBytesReader(w, r.Body, s.cfg.Limits.MaxUploadBlob+1))
	if declaredSize {
		body = &sizedReader{r: body, left: want}
	}
	_, err = s.st.Blobs().PutStream(ctx, digest, body, s.cfg.Limits.MaxUploadBlob)
	var maxErr *http.MaxBytesError
	switch {
	case errors.Is(err, errWrongSize):
		s.respondErr(w, r, fail(http.StatusBadRequest, "size-mismatch", "the upload does not have the %d bytes that its payload declared", want))
		return
	case errors.Is(err, store.ErrBlobTooLarge), errors.As(err, &maxErr):
		s.respondErr(w, r, fail(http.StatusRequestEntityTooLarge, "too-large", "blob exceeds %d bytes", s.cfg.Limits.MaxUploadBlob))
		return
	case errors.Is(err, store.ErrDigestMismatch):
		s.respondErr(w, r, fail(http.StatusBadRequest, "digest-mismatch", "the content does not hash to %s", digest))
		return
	case err != nil:
		s.respondErr(w, r, err)
		return
	}
	// A blob that a stored payload of the session declares, and that this upload brought, can now
	// enter the bundle, however the upload proved its session. The declaration is read again
	// after the store: a payload committed while the body was on its way counts.
	reseal := declared && !existed
	if !existed && !reseal {
		if _, decl, err := s.declaredSize(ctx, sid, digest); err != nil {
			s.log.Warn("read the blob's declaration", "sid", sid, "err", err)
		} else {
			reseal = decl
		}
	}
	if byCookie && !replay {
		s.bindConn(ctx, sid)
		segs, err := s.st.Segments(ctx, sid)
		reseal = reseal || (err == nil && len(segs) > 0)
	}
	if reseal {
		if _, err := s.RebuildBundle(ctx, sid); err != nil {
			s.log.Error("rebuild bundle after upload", "sid", sid, "err", err)
		}
	}
	status, code := http.StatusCreated, "stored"
	if existed {
		status, code = http.StatusOK, "exists"
	}
	writeJSON(w, status, map[string]string{"status": code, "sha256": digest})
}

// errWrongSize reports an upload whose length is not the one its payload declared.
var errWrongSize = errors.New("ingest: the upload is not of the declared size")

// sizedReader reads r and fails with errWrongSize when r holds more or fewer than left bytes.
type sizedReader struct {
	r    io.Reader
	left int64
}

func (s *sizedReader) Read(p []byte) (int, error) {
	n, err := s.r.Read(p)
	s.left -= int64(n)
	switch {
	case s.left < 0:
		return n, errWrongSize
	case errors.Is(err, io.EOF) && s.left > 0:
		return n, errWrongSize
	}
	return n, err
}

// blobProof checks Nunchi-Sid and Nunchi-Nonce for an upload without the session cookie. An open
// nonce of the session (issued, not yet used) may upload any blob, ahead of its payload. A
// consumed nonce, which bundles contain, may upload only a blob that its own payload declared with
// encoding "upload": bytes the bundle already names by digest. declared reports that case.
func (s *Service) blobProof(ctx context.Context, sid, nonce, digest string) (ok, declared bool, err error) {
	st, known, err := s.st.SettleNonce(ctx, nonce)
	if err != nil || !known || st.SID != sid {
		return false, false, err
	}
	if st.Open() {
		return true, false, nil
	}
	if st.UsedBy == "" {
		return false, false, nil // expired unused, or closed when its probe window ended
	}
	segs, err := s.st.Segments(ctx, sid)
	if err != nil {
		return false, false, err
	}
	for _, seg := range segs {
		if seg.PayloadID != st.UsedBy {
			continue
		}
		for _, b := range seg.Blobs {
			if b.SHA256 == digest && b.Encoding == "upload" {
				return true, true, nil
			}
		}
	}
	return false, false, nil
}

// declaredSize returns the size that a stored payload of the session declares for a blob.
func (s *Service) declaredSize(ctx context.Context, sid, digest string) (int64, bool, error) {
	segs, err := s.st.Segments(ctx, sid)
	if err != nil {
		return 0, false, err
	}
	for _, seg := range segs {
		for _, b := range seg.Blobs {
			if b.SHA256 == digest {
				return b.Bytes, true, nil
			}
		}
	}
	return 0, false, nil
}
