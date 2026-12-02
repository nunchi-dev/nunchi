package ingest

import (
	"errors"
	"net/http"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// handleBlob stores a blob sent with encoding "upload" (PUT /blobs/{sha256}). The body is the raw
// content; it is accepted only when its SHA-256 matches the path. The request proves its session
// like a payload does when the cookie cannot be sent (an API on another site): the session cookie,
// or Nunchi-Sid with a Nunchi-Nonce issued to (or used by) that session.
func (s *Service) handleBlob(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	digest := r.PathValue("sha256")
	if !store.ValidDigest(digest) {
		s.respondErr(w, r, fail(http.StatusBadRequest, "bad-digest", "the path must be a lowercase hex SHA-256"))
		return
	}
	sid, _, err := s.sessionFromCookie(r)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	if hsid, hnonce := r.Header.Get("Nunchi-Sid"), r.Header.Get("Nunchi-Nonce"); sid == "" && idRE.MatchString(hsid) && idRE.MatchString(hnonce) {
		owner, ok, err := s.st.NonceSession(ctx, hnonce)
		if err != nil {
			s.respondErr(w, r, err)
			return
		}
		if ok && owner == hsid {
			sid = hsid
		}
	}
	if sid == "" {
		s.respondErr(w, r, fail(http.StatusForbidden, "no-session", "blob uploads need the session cookie, or Nunchi-Sid with a Nunchi-Nonce issued to that session"))
		return
	}
	if _, ok, err := s.st.Session(ctx, sid); err != nil {
		s.respondErr(w, r, err)
		return
	} else if !ok {
		s.respondErr(w, r, fail(http.StatusForbidden, "no-session", "unknown session"))
		return
	}
	if !s.allow(ctx, "blob-session", sid, s.cfg.Rates.BlobPerSession) {
		s.respondErr(w, r, fail(http.StatusTooManyRequests, "rate-limited", "too many blob uploads for this session"))
		return
	}
	if r.ContentLength > s.cfg.Limits.MaxUploadBlob {
		s.respondErr(w, r, fail(http.StatusRequestEntityTooLarge, "too-large", "blob exceeds %d bytes", s.cfg.Limits.MaxUploadBlob))
		return
	}
	existed, err := s.st.Blobs().Has(ctx, digest)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	if !existed {
		_, err := s.st.Blobs().PutStream(ctx, digest, http.MaxBytesReader(w, r.Body, s.cfg.Limits.MaxUploadBlob+1), s.cfg.Limits.MaxUploadBlob)
		var maxErr *http.MaxBytesError
		switch {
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
	}
	s.bindConn(ctx, sid)
	if segs, err := s.st.Segments(ctx, sid); err == nil && len(segs) > 0 {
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
