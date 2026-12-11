package ingest

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// UploadWindow is how long after a payload is first accepted the blobs it declares with encoding
// "upload" may still arrive (server-api.md, "Blob uploads"). Each upload in the window reseals the
// bundle with the blob. Once the window of every payload that declares a blob has ended, an upload
// of it is answered 410 upload-closed, and the bundle's missingBlobs entry for it is final. Replay
// mode takes every upload: it rebuilds what the window let in.
const UploadWindow = 10 * time.Minute

// handleBlob stores a blob sent with encoding "upload" (PUT /blobs/{sha256}). The body is the raw
// content; it is accepted only when its SHA-256 matches the path. The request proves its session
// with the session cookie or, when the cookie cannot be sent (an API on another site), with
// Nunchi-Sid and a Nunchi-Nonce (blobProof). Only the cookie binds the request's connection to the
// session; a nonce-only upload adds no connection, so nothing read from a bundle adds evidence.
// An upload that names a session other than the cookie's with Nunchi-Sid, and proves it, is filed
// there, where the payload that declares the blob is, and binds nothing: one that the cookie's
// session replaced (holds), or any with a nonce. A session whose visit is over takes no upload
// (413 session-full).
//
// A blob that no payload of the session declares may be uploaded ahead of its payload, and one the
// bundle holds may be sent again. One that a payload declares and the bundle lacks is taken while
// the UploadWindow of a payload declaring it runs (uploadScope.admits). An upload refused for its
// size or digest marks a declared blob rejected for the session (refuseUpload), but not one that
// only a used nonce proves: bundles contain those, and what a bundle holds changes no evidence.
func (s *Service) handleBlob(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	digest := r.PathValue("sha256")
	if !store.ValidDigest(digest) {
		s.respondErr(w, r, fail(http.StatusBadRequest, "bad-digest", "the path must be a lowercase hex SHA-256"))
		return
	}
	// A replayed upload (replay mode, loopback, X-Nunchi-Replay) proves its session like any other
	// and binds nothing; outside replay mode the header is answered 403.
	replay, err := s.replayRequest(r)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	// Whether the upload is taken is decided in a turn of its network, before its body is read. It
	// is stored in another.
	ctx, turn, err := s.turn(ctx, false)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	defer func() { turn.leave() }()
	sid, _, err := s.sessionFromCookie(r)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	byCookie, usedBy := sid != "", ""
	hsid, hnonce := r.Header.Get("Nunchi-Sid"), r.Header.Get("Nunchi-Nonce")
	if hsid != sid && idRE.MatchString(hsid) {
		proven, err := s.holds(ctx, sid, hsid)
		payload := ""
		if err == nil && !proven && idRE.MatchString(hnonce) {
			proven, payload, err = s.blobProof(ctx, hsid, hnonce, digest)
		}
		if err != nil {
			s.respondErr(w, r, err)
			return
		}
		if proven {
			sid, byCookie, usedBy = hsid, false, payload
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
	if over, err := s.visitOver(ctx, sid); err != nil {
		s.respondErr(w, r, err)
		return
	} else if over {
		s.respondErr(w, r, errSessionFull(s.cfg.Limits))
		return
	}
	if !replay && !s.allow(ctx, "blob-session", sid, s.cfg.Rates.BlobPerSession) {
		s.respondErr(w, r, fail(http.StatusTooManyRequests, "rate-limited", "too many blob uploads for this session"))
		return
	}
	// refuse records a refused upload, unless all that proves its session is a used nonce. Replay
	// mode rebuilds what the original server recorded, and its uploads name stored nonces.
	refuse := func() {
		if usedBy == "" || replay {
			ctx := context.WithoutCancel(ctx)
			if s.refuseUpload(ctx, sid, digest, replay) && !replay {
				_ = s.chargeStored(ctx, r, rejectionBytes) // the upload is refused either way
			}
		}
	}
	scope, err := s.uploadScope(ctx, sid, digest)
	if err == nil && !replay {
		err = scope.admits(usedBy, s.now())
	}
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	if r.ContentLength > s.cfg.Limits.MaxUploadBlob {
		refuse()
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
	_, existed, err := s.st.Blobs().Size(ctx, digest) // a metadata lookup: it never reads the blob
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	turn.leave()
	// The body is read and stored even when the digest is known: storing checks the content
	// against its digest and rewrites a damaged copy. A declared size is checked while the body
	// is read, before anything is stored: an upload of another size stores nothing. Nothing is
	// ever deleted here, because blobs are shared by digest: another request may have stored the
	// same content meanwhile, and a sealed bundle may list it.
	body := io.Reader(&heldReader{r: http.MaxBytesReader(w, r.Body, s.cfg.Limits.MaxUploadBlob+1), req: requestOf(ctx)})
	if scope.declared {
		body = &sizedReader{r: body, left: scope.size}
	}
	content, err := io.ReadAll(body)
	var terr error
	if ctx, turn, terr = s.turn(ctx, false); terr != nil {
		s.respondErr(w, r, terr)
		return
	}
	if err == nil {
		_, err = s.st.Blobs().PutStream(ctx, digest, bytes.NewReader(content), s.cfg.Limits.MaxUploadBlob)
	}
	// The body is here, or was refused. The client may go now: what became of the upload is
	// recorded all the same, or the bundle would lack a blob that the server holds.
	ctx = context.WithoutCancel(ctx)
	var maxErr *http.MaxBytesError
	switch {
	case errors.Is(err, errWrongSize):
		refuse()
		s.respondErr(w, r, fail(http.StatusBadRequest, "size-mismatch", "the upload does not have the %d bytes that its payload declared", scope.size))
		return
	case errors.Is(err, store.ErrBlobTooLarge), errors.As(err, &maxErr):
		refuse()
		s.respondErr(w, r, fail(http.StatusRequestEntityTooLarge, "too-large", "blob exceeds %d bytes", s.cfg.Limits.MaxUploadBlob))
		return
	case errors.Is(err, store.ErrDigestMismatch):
		refuse()
		s.respondErr(w, r, fail(http.StatusBadRequest, "digest-mismatch", "the content does not hash to %s", digest))
		return
	case err != nil:
		s.respondErr(w, r, err)
		return
	}
	reseal, err := s.receiveUpload(ctx, sid, digest)
	if err != nil {
		// The blob is stored, but the session has not recorded it: the client sends it again.
		s.respondErr(w, r, err)
		return
	}
	if byCookie && !replay {
		s.bindLive(ctx, sid)
		s.steer(ctx, sid)
		segs, err := s.st.Segments(ctx, sid)
		reseal = reseal || (err == nil && len(segs) > 0)
	}
	if reseal {
		s.resealAfterUpload(ctx, sid, replay)
	}
	status, code := http.StatusCreated, "stored"
	if existed {
		status, code = http.StatusOK, "exists"
	}
	writeJSON(w, status, map[string]string{"status": code, "sha256": digest})
}

// errUploadClosed answers an upload that no open UploadWindow admits.
func errUploadClosed() error {
	return fail(http.StatusGone, "upload-closed", "the payloads that declare this blob were accepted more than %v ago; the bundle lists it in missingBlobs", UploadWindow)
}

// uploadScope is what a session's payloads say about one blob: whether one declares it, the size
// of its first declaration, whether the session holds it (received, or declared inline) or had an
// upload of it refused, and when the UploadWindow of each payload declaring it as an upload ends.
type uploadScope struct {
	declared bool
	size     int64
	received bool
	rejected bool
	windows  map[string]time.Time // payloadId → end of its UploadWindow
}

func (s *Service) uploadScope(ctx context.Context, sid, digest string) (uploadScope, error) {
	segs, err := s.st.Segments(ctx, sid)
	if err != nil {
		return uploadScope{}, err
	}
	sc := uploadScope{windows: map[string]time.Time{}}
	for _, seg := range segs {
		for _, b := range seg.Blobs {
			if b.SHA256 != digest {
				continue
			}
			if !sc.declared {
				sc.declared, sc.size = true, b.Bytes
			}
			if b.Encoding == "upload" {
				sc.windows[seg.PayloadID] = seg.ReceivedAt.Add(UploadWindow)
			} else {
				sc.received = true // stored with its payload
			}
		}
	}
	received, rejected, err := s.st.BlobOutcome(ctx, sid, digest)
	if err != nil {
		return uploadScope{}, err
	}
	sc.received = sc.received || received
	sc.rejected = rejected && !sc.received
	return sc, nil
}

// admits answers an upload at time at: nil when the scope takes it, else 410 upload-closed. usedBy
// is the payload whose consumed nonce proves the upload, or "" for the cookie or an open nonce. A
// consumed nonce proves only a late upload for its own payload, while that payload's window runs.
// Otherwise a blob no payload declares yet, or one the session holds, may always be sent; one
// that payloads declare and the session lacks only while one of their windows runs.
func (sc uploadScope) admits(usedBy string, at time.Time) error {
	if usedBy != "" {
		if end, ok := sc.windows[usedBy]; ok && at.Before(end) {
			return nil
		}
		return errUploadClosed()
	}
	if !sc.declared || sc.received {
		return nil
	}
	for _, end := range sc.windows {
		if at.Before(end) {
			return nil
		}
	}
	return errUploadClosed()
}

// receiveUpload records, under the session lock, that the session holds an uploaded blob that its
// payloads declare, and reports whether the bundle must be resealed with it. The declarations are
// read after the store: a payload committed while the body was on its way counts.
func (s *Service) receiveUpload(ctx context.Context, sid, digest string) (bool, error) {
	unlock := s.lockSession(sid)
	defer unlock()
	if exists, err := s.sessionExists(ctx, sid); err != nil || !exists {
		return false, err
	}
	sc, err := s.uploadScope(ctx, sid, digest)
	if err != nil || !sc.declared || sc.received {
		return false, err
	}
	return true, s.st.MarkBlobsReceived(ctx, sid, digest)
}

// refuseUpload records that an upload of a blob that a payload declares was refused for its size
// or digest, unless the session holds the blob, and reseals: its missingBlobs entry then says
// rejected. A refused upload that no payload declares is not recorded: a client may send any
// number of them, of any digest. It reports whether it recorded the upload.
func (s *Service) refuseUpload(ctx context.Context, sid, digest string, replay bool) bool {
	unlock := s.lockSession(sid)
	defer unlock()
	exists, err := s.sessionExists(ctx, sid)
	if err != nil || !exists {
		if err != nil {
			s.log.Warn("record a refused upload", "sid", sid, "err", err)
		}
		return false
	}
	sc, err := s.uploadScope(ctx, sid, digest)
	if err != nil || !sc.declared || sc.received || sc.rejected {
		if err != nil {
			s.log.Warn("record a refused upload", "sid", sid, "err", err)
		}
		return false
	}
	if err := s.st.MarkBlobRejected(ctx, sid, digest); err != nil {
		s.log.Warn("record a refused upload", "sid", sid, "err", err)
		return false
	}
	if s.resealSoon(ctx, resealUpload, sid, replay) {
		if _, _, err := s.rebuild(ctx, sid); err != nil {
			s.log.Error("rebuild bundle after a refused upload", "sid", sid, "err", err)
			if err := s.st.ScheduleReseal(ctx, sid, s.now()); err != nil {
				s.log.Error("schedule a reseal", "sid", sid, "err", err)
			}
		}
	}
	return true
}

// rejectionBytes is what the record of a refused upload costs its network's storage budget: the
// digest that the session keeps.
const rejectionBytes = 64

// What makes a session's bundle be resealed without a payload (resealSoon).
const (
	resealUpload  = "upload-reseal"
	resealSession = "session-reseal" // POST /session, on a new connection for example
	resealConn    = "conn-reseal"    // GET /v1/report, on the session's first connection over TCP
)

// resealSoon reports whether an upload, a POST /session or a GET /v1/report reseals its session's bundle at once:
// the first one of its kind that a session sends in a minute does. The others are left to the
// reseal sweep, which seals all of them in one reseal, so that uploading declared blobs one at a
// time, or resuming a session on one new connection after another, does not rewrite the bundle for
// each (server-api.md, "Blob uploads"). While the network that started the session has spent its
// storage budget, every one waits for the budget's next window. Replay mode reseals at once: its
// harness reads the bundle right after.
func (s *Service) resealSoon(ctx context.Context, kind, sid string, replay bool) bool {
	if replay {
		return true
	}
	at := s.now()
	if wait := s.budgetWait(ctx, sid); wait > 0 {
		at = at.Add(wait)
	} else if ok, err := s.st.Allow(ctx, kind, sid, 1, time.Minute); err != nil || ok {
		return true
	}
	if err := s.st.ScheduleReseal(ctx, sid, at); err != nil {
		s.log.Error("schedule a reseal", "sid", sid, "err", err)
	}
	return false
}

// resealAfterUpload reseals a session's bundle after an upload, or leaves it to the reseal sweep
// (resealSoon); when the reseal fails, the sweep tries again.
func (s *Service) resealAfterUpload(ctx context.Context, sid string, replay bool) {
	if !s.resealSoon(ctx, resealUpload, sid, replay) {
		return
	}
	if _, err := s.RebuildBundle(ctx, sid); err != nil {
		s.log.Error("rebuild bundle after upload", "sid", sid, "err", err)
		if err := s.st.ScheduleReseal(ctx, sid, s.now()); err != nil {
			s.log.Error("schedule a reseal", "sid", sid, "err", err)
		}
	}
}

// heldReader counts what it reads among the bytes that a request holds (request.hold).
type heldReader struct {
	r   io.Reader
	req *request
}

func (h *heldReader) Read(p []byte) (int, error) {
	n, err := h.r.Read(p)
	if herr := h.req.hold(int64(n)); herr != nil {
		return n, herr
	}
	return n, err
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
// nonce of the session (issued, not yet used) proves the session like the cookie. A consumed
// nonce, which bundles contain, proves only a late upload for its own payload: a blob that payload
// declared with encoding "upload", while its UploadWindow runs (uploadScope.admits). usedBy names
// that payload.
func (s *Service) blobProof(ctx context.Context, sid, nonce, digest string) (ok bool, usedBy string, err error) {
	st, known, err := s.st.SettleNonce(ctx, nonce)
	if err != nil || !known || st.SID != sid {
		return false, "", err
	}
	if st.Open() {
		return true, "", nil
	}
	if st.UsedBy == "" {
		return false, "", nil // expired unused, or closed when its probe window ended
	}
	segs, err := s.st.Segments(ctx, sid)
	if err != nil {
		return false, "", err
	}
	for _, seg := range segs {
		if seg.PayloadID != st.UsedBy {
			continue
		}
		for _, b := range seg.Blobs {
			if b.SHA256 == digest && b.Encoding == "upload" {
				return true, st.UsedBy, nil
			}
		}
	}
	return false, "", nil
}
