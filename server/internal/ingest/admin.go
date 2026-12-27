package ingest

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// The admin listener's routes: the analysis hand-off with the analysis worker (track W5) and the
// operator endpoints (docs/proposals/W3-contract.md §4, "Analysis hand-off and operator API").
// They hold personal data and must never be registered on the public listener.

// Files the analysis worker uploads. The derived/ documents are sealed into the bundle; the index/
// parts depend on the dataset and are only kept for the operator endpoints.
const (
	DerivedFingerprintsPath = "derived/fingerprints.json"
	DerivedAnomaliesPath    = "derived/anomalies.json"
	// DerivedAdaptersPath carries the client and model entries of the report's adapters[] (W9's
	// adapters, run by the worker); the network entries come from derived/network.json.
	DerivedAdaptersPath = "derived/adapters.json"
	IndexUniquenessPath = "index/uniqueness.json"
	IndexAnomaliesPath  = "index/anomalies.json"

	// maxAnalysisUpload bounds one analysis: its derived files and index entries together
	// (docs/specs/evidence-bundle.md, "Limits on bundle files"). The multipart framing around
	// them may take up to maxUploadFraming more.
	maxAnalysisUpload = 32 << 20
	maxUploadFraming  = 1 << 20
	maxStatsBody      = 16 << 20
	maxWait           = 30 * time.Second
)

var (
	fingerprintIDs = []string{"browserFP", "deviceFP", "networkFP"}
	anomalyKinds   = []string{"bot", "spoofing", "privacy"}
	severities     = []string{"info", "low", "medium", "high"}
	osFamilies     = []string{"windows", "macos", "linux", "android", "ios", "ipados", "chromeos", "other"}
)

// AdminHandler returns the admin routes. When token is not empty every request must carry
// "Authorization: Bearer <token>". On a loopback listener every request must also name a loopback
// host (localhost, 127.0.0.0/8 or ::1) in Host and, when it carries Origin, come from a loopback
// origin. A web page that rebinds its own name to 127.0.0.1 sends its own name in Host, so DNS
// rebinding cannot reach the listener. Pages of Config.StatsOrigins may also read GET /v1/stats
// (statsCORS), and nothing else. Config.StatsToken, when it is set, is a second bearer token that
// reads GET /v1/stats and nothing else (adminGuard).
func (s *Service) AdminHandler(token string, loopback bool) http.Handler {
	mux := http.NewServeMux()
	s.RegisterAdmin(mux)
	return adminGuard(mux, token, s.cfg.StatsToken, loopback, s.cfg.StatsOrigins)
}

// AdminStarting returns what the admin listener answers while there is no Service yet, to whom
// AdminHandler would answer: 503 "starting", and to come again in a second. The server waits for
// its store then. The analysis worker must find it at its address all the same: a worker that can
// connect to nobody there for long takes its network for gone, and ends.
func AdminStarting(token, statsToken string, loopback bool, statsOrigins []string) http.Handler {
	return adminGuard(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "1")
		writeProblem(w, http.StatusServiceUnavailable, "starting", "the server is starting: come again")
	}), token, statsToken, loopback, statsOrigins)
}

// adminGuard lets the requests through to h that the admin listener answers (AdminHandler).
//
// token is the admin token, which every request needs when it is set. statsToken, when it is set,
// reads the statistics (GET or HEAD /v1/stats) and nothing else, so that a dashboard's page holds no
// token that exports bundles or writes. A listener without an admin token, which only a loopback
// one may be, takes requests without a token, but those of a page of the stats origins, which need
// the stats token: with none, such a page reads nothing (nunchi-server does not start so).
func adminGuard(h http.Handler, token, statsToken string, loopback bool, statsOrigins []string) http.Handler {
	if token != "" || statsToken != "" || len(statsOrigins) > 0 {
		want, wantStats := []byte("Bearer "+token), []byte("Bearer "+statsToken)
		next := h
		h = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			auth := []byte(r.Header.Get("Authorization"))
			ok := token != "" && subtle.ConstantTimeCompare(auth, want) == 1
			if !ok && statsToken != "" && statsRead(r) && r.Method != http.MethodOptions {
				ok = subtle.ConstantTimeCompare(auth, wantStats) == 1
			}
			if !ok && token == "" {
				ok = !slices.Contains(statsOrigins, r.Header.Get("Origin"))
			}
			if !ok {
				w.Header().Set("WWW-Authenticate", `Bearer realm="nunchi-admin"`)
				writeProblem(w, http.StatusUnauthorized, "unauthorized", "a valid bearer token is required")
				return
			}
			next.ServeHTTP(w, r)
		})
	}
	if len(statsOrigins) > 0 {
		h = statsCORS(h, statsOrigins)
	}
	if loopback {
		next := h
		h = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !loopbackHost(r.Host) {
				writeProblem(w, http.StatusMisdirectedRequest, "not-loopback", "the admin listener answers only requests for localhost or a loopback address")
				return
			}
			if o := r.Header.Get("Origin"); o != "" && !(statsRead(r) && slices.Contains(statsOrigins, o)) {
				if u, err := url.Parse(o); err != nil || !loopbackHost(u.Host) {
					writeProblem(w, http.StatusForbidden, "cross-origin", "the admin listener answers no request from a web page of another origin")
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	}
	return h
}

// statsPath is the one admin route that pages of the stats origins may read: k-anonymous aggregates
// with no session in them. /v1/anomalies lists sessions, and stays closed to them.
const statsPath = "/v1/stats"

// statsRead reports whether r reads the statistics: a GET or HEAD of statsPath, or its preflight.
func statsRead(r *http.Request) bool {
	if r.URL.Path != statsPath {
		return false
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		return true
	case http.MethodOptions:
		switch r.Header.Get("Access-Control-Request-Method") {
		case http.MethodGet, http.MethodHead: // Firefox asks again for a HEAD
			return true
		}
	}
	return false
}

// statsCORS lets pages of origins (exact match) read GET /v1/stats. They send no cookies, and no
// client certificate: a bearer token, the stats token or the admin token, goes in Authorization,
// which a preflight allows. The
// preflight itself carries no token, and is answered here with the CORS headers alone. A page on a
// public address that reads a loopback listener also gets Access-Control-Allow-Private-Network
// when it asks for it (Private Network Access).
func statsCORS(next http.Handler, origins []string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == statsPath {
			w.Header().Add("Vary", "Origin")
		}
		origin := r.Header.Get("Origin")
		if origin == "" || !statsRead(r) || !slices.Contains(origins, origin) {
			next.ServeHTTP(w, r)
			return
		}
		h := w.Header()
		h.Set("Access-Control-Allow-Origin", origin)
		if r.Method != http.MethodOptions {
			h.Set("Access-Control-Expose-Headers", "Retry-After")
			next.ServeHTTP(w, r)
			return
		}
		h.Set("Access-Control-Allow-Methods", "GET, HEAD")
		h.Set("Access-Control-Allow-Headers", "Authorization")
		h.Set("Access-Control-Max-Age", "600")
		if r.Header.Get("Access-Control-Request-Private-Network") == "true" {
			h.Set("Access-Control-Allow-Private-Network", "true")
		}
		h.Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
	})
}

// loopbackHost reports whether a Host header value (or an origin's host) names the loopback
// interface: localhost, or a loopback IP address, with or without a port.
func loopbackHost(hostport string) bool {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	}
	host = strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.Unmap().IsLoopback()
}

// RegisterAdmin adds the admin routes to mux.
func (s *Service) RegisterAdmin(mux *http.ServeMux) {
	mux.HandleFunc("GET /admin/v1/analysis/pending", s.handlePending)
	mux.HandleFunc("GET /admin/v1/bundles", s.handleFeed)
	mux.HandleFunc("GET /admin/v1/bundles/{sid}", s.handleExport)
	mux.HandleFunc("PUT /admin/v1/bundles/{sid}/derived", s.handleDerived)
	mux.HandleFunc("PUT /admin/v1/stats", s.handlePutStats)
	mux.HandleFunc("GET /v1/stats", s.handleStats)
	mux.HandleFunc("GET /v1/anomalies", s.handleAnomalies)
}

// analysisFiles are the files besides client/ that the analysis worker reads.
var analysisFiles = []string{"network/signals.jsonl", "network/css-probes.jsonl", DroppedPath, NetworkDerivedPath}

// AnalysisInputs returns the digest of what the analysis worker reads from a bundle: every client/
// file and the network files in analysisFiles (as [path, sha256] pairs sorted by path), the manifest
// segments, and missingBlobs when there are any. Sealing the worker's own documents
// leaves it unchanged.
func AnalysisInputs(m *contract.BundleManifest) (string, error) {
	files := []any{}
	paths := make([]string, 0, len(m.Files))
	digests := map[string]string{}
	for _, f := range m.Files {
		if strings.HasPrefix(f.Path, "client/") || slices.Contains(analysisFiles, f.Path) {
			paths = append(paths, f.Path)
			digests[f.Path] = f.SHA256
		}
	}
	slices.Sort(paths)
	for _, p := range paths {
		files = append(files, []any{p, digests[p]})
	}
	segments := asJSON(m.Segments)
	if segments == nil {
		segments = []any{}
	}
	doc := map[string]any{"files": files, "segments": segments}
	if len(m.MissingBlobs) > 0 { // a blob that arrives, or a reason that changes, is new input
		doc["missingBlobs"] = asJSON(m.MissingBlobs)
	}
	data, err := canonjson.Marshal(doc)
	if err != nil {
		return "", err
	}
	return store.Digest(data), nil
}

// notifier wakes long-polling requests when the pending list or the feed changes.
type notifier struct {
	mu sync.Mutex
	ch chan struct{}
}

// wait returns a channel that is closed at the next broadcast.
func (n *notifier) wait() <-chan struct{} {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.ch == nil {
		n.ch = make(chan struct{})
	}
	return n.ch
}

func (n *notifier) broadcast() {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.ch != nil {
		close(n.ch)
		n.ch = nil
	}
}

// longPoll calls fetch until it reports a non-empty answer or the wait is over.
func (s *Service) longPoll(r *http.Request, wait time.Duration, fetch func() (bool, error)) error {
	deadline := time.Now().Add(wait)
	for {
		changed := s.changes.wait()
		done, err := fetch()
		left := time.Until(deadline)
		if err != nil || done || left <= 0 {
			return err
		}
		timer := time.NewTimer(left)
		select {
		case <-changed:
		case <-timer.C:
		case <-r.Context().Done():
			timer.Stop()
			return r.Context().Err()
		}
		timer.Stop()
	}
}

// writeProblem answers with an RFC 9457 problem document.
func writeProblem(w http.ResponseWriter, status int, code, detail string) {
	if len(detail) > 512 {
		detail = detail[:512]
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]any{
		"type": "about:blank", "title": http.StatusText(status), "status": status, "code": code, "detail": detail,
	})
}

func (s *Service) adminErr(w http.ResponseWriter, r *http.Request, err error) {
	var he *httpError
	switch {
	case errors.As(err, &he):
		if he.retryAfter > 0 {
			w.Header().Set("Retry-After", retryAfter(he.retryAfter))
		}
		writeProblem(w, he.status, he.code, he.detail)
	case errors.Is(err, context.Canceled):
		// the client went away
	default:
		s.log.Error("admin", "path", r.URL.Path, "err", err)
		writeProblem(w, http.StatusInternalServerError, "internal", "")
	}
}

func intParam(r *http.Request, name string, def, lo, hi int) (int, error) {
	v := r.URL.Query().Get(name)
	if v == "" {
		return def, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < lo || n > hi {
		return 0, fail(http.StatusBadRequest, "bad-parameter", "%s must be an integer from %d to %d", name, lo, hi)
	}
	return n, nil
}

func waitParam(r *http.Request) (time.Duration, error) {
	n, err := intParam(r, "wait", 0, 0, int(maxWait/time.Second))
	return time.Duration(n) * time.Second, err
}

// manifestAt loads the manifest stored under digest.
func (s *Service) manifestAt(ctx context.Context, digest string) (*contract.BundleManifest, error) {
	data, err := s.st.Blobs().Get(ctx, digest)
	if err != nil {
		return nil, err
	}
	var m contract.BundleManifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, err
	}
	return &m, nil
}

type pendingItem struct {
	SID      string `json:"sid"`
	Manifest string `json:"manifest"`
	Inputs   string `json:"inputs"`
	SealedAt string `json:"sealedAt"`
	Network  string `json:"network,omitempty"` // networkTag
}

// handlePending lists the sessions whose bundle waits for analysis, oldest seal first, after a
// cursor. A bundle that the worker cannot analyse stays listed, and the cursor passes it: whoever
// sends many of them hides no newer one. An entry never appears behind a cursor that this process
// gave (store.MarkPending); with several processes whose clocks differ, one may.
func (s *Service) handlePending(w http.ResponseWriter, r *http.Request) {
	limit, err := intParam(r, "limit", 100, 1, 1000)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	wait, err := waitParam(r)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	next := r.URL.Query().Get("after")
	after, ok := parsePendingCursor(next)
	if next != "" && !ok {
		s.adminErr(w, r, fail(http.StatusBadRequest, "bad-cursor", "after is not a cursor of this list"))
		return
	}
	ctx := r.Context()
	items := []pendingItem{}
	var last store.PendingAnalysis
	err = s.longPoll(r, wait, func() (bool, error) {
		list, err := s.st.PendingAnalyses(ctx)
		if err != nil {
			return false, err
		}
		items = items[:0]
		for _, p := range list {
			if len(items) == limit {
				break
			}
			if next != "" && !after.Before(p) {
				continue
			}
			if _, ok, err := s.st.BundleOf(ctx, p.SID); err != nil {
				return false, err
			} else if !ok { // deleted or expired meanwhile
				if err := s.st.ClearPending(ctx, p.SID); err != nil {
					return false, err
				}
				continue
			}
			items = append(items, pendingItem{SID: p.SID, Manifest: p.Manifest, Inputs: p.Inputs, SealedAt: formatTime(p.SealedAt), Network: p.Network})
			last = p
		}
		return len(items) > 0, nil
	})
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	if len(items) > 0 {
		next = pendingCursor(last)
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "next": next})
}

// pendingCursor is the place of a session in the pending list: when its bundle was sealed, and
// its id. Cursors are opaque to clients.
func pendingCursor(p store.PendingAnalysis) string {
	return strconv.FormatInt(p.SealedAt.UnixNano(), 10) + "." + p.SID
}

func parsePendingCursor(c string) (store.PendingAnalysis, bool) {
	at, sid, ok := strings.Cut(c, ".")
	n, err := strconv.ParseInt(at, 10, 64)
	if !ok || err != nil {
		return store.PendingAnalysis{}, false
	}
	return store.PendingAnalysis{SID: sid, SealedAt: time.Unix(0, n).UTC()}, true
}

type feedItem struct {
	Seq         int64   `json:"seq"`
	SID         string  `json:"sid"`
	Type        string  `json:"type"`
	Manifest    *string `json:"manifest"`
	Contributes bool    `json:"contributes"`
	At          string  `json:"at"`
}

// handleFeed answers the bundle feed after a cursor.
func (s *Service) handleFeed(w http.ResponseWriter, r *http.Request) {
	limit, err := intParam(r, "limit", 100, 1, 1000)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	wait, err := waitParam(r)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	after := r.URL.Query().Get("after")
	var items []store.FeedItem
	var next string
	err = s.longPoll(r, wait, func() (bool, error) {
		var err error
		items, next, err = s.st.Feed(r.Context(), after, limit)
		return len(items) > 0, err
	})
	switch {
	case errors.Is(err, store.ErrFeedExpired):
		err = fail(http.StatusGone, "cursor-expired", "the cursor is older than the kept history; start again without after")
	case errors.Is(err, store.ErrBadCursor):
		err = fail(http.StatusBadRequest, "bad-cursor", "after is not a cursor of this feed")
	}
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	out := make([]feedItem, len(items))
	for i, it := range items {
		out[i] = feedItem{Seq: it.Seq, SID: it.SID, Type: it.Type, Manifest: it.Manifest, Contributes: it.Contributes, At: formatTime(it.At)}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": out, "next": next})
}

// handleExport answers the session's bundle as a deterministic tar archive. Visitors decide how
// large a bundle is. So when the client says how much it takes (maxBytes), a larger bundle is
// refused by the sizes in its manifest, before any of its files is read; and a bundle is sent one
// file at a time.
func (s *Service) handleExport(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	sid := r.PathValue("sid")
	maxBytes, err := intParam(r, "maxBytes", 0, 1, math.MaxInt)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	digest, ok, err := s.st.BundleOf(ctx, sid)
	if err == nil && !ok {
		err = fail(http.StatusNotFound, "no-bundle", "no bundle for this session")
	}
	var m *contract.BundleManifest
	if err == nil {
		m, err = s.manifestAt(ctx, digest)
	}
	if err == nil && maxBytes > 0 {
		var size int64
		if size, err = bundle.Size(m); err == nil && size > int64(maxBytes) {
			err = fail(http.StatusRequestEntityTooLarge, "bundle-too-large", "the bundle has %d bytes, more than maxBytes", size)
		}
	}
	var inputs string
	if err == nil {
		inputs, err = AnalysisInputs(m)
	}
	if err == nil { // the last moment to answer with an error
		err = bundle.Check(ctx, m, s.st.Blobs())
	}
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "application/x-tar")
	h.Set("Nunchi-Manifest", digest)
	h.Set("Nunchi-Analysis-Inputs", inputs)
	h.Set("ETag", `"`+digest+`"`)
	w.WriteHeader(http.StatusOK)
	if err := bundle.StreamTar(ctx, w, m, s.st.Blobs()); err != nil {
		if ctx.Err() == nil {
			s.log.Error("export", "sid", sid, "err", err)
		}
		// The connection ends before the end of the answer, so that no client takes the files
		// sent so far for the bundle.
		panic(http.ErrAbortHandler)
	}
}

// derivedDoc holds the fields of an analysis document that the server checks.
type derivedDoc struct {
	SessionID  string            `json:"sessionId"`
	Suite      string            `json:"suite"`
	Algorithms map[string]string `json:"algorithms"`
}

// handleDerived stores the analysis worker's documents for the bundle it analysed and reseals it.
func (s *Service) handleDerived(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	sid := r.PathValue("sid")
	basedOn := r.URL.Query().Get("basedOn")
	if !store.ValidDigest(basedOn) {
		s.adminErr(w, r, fail(http.StatusBadRequest, "bad-parameter", "basedOn must be the SHA-256 of the analysed manifest"))
		return
	}
	parts, err := readParts(w, r)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	unlock := s.lockSession(sid)
	defer unlock()
	digest, err := s.storeAnalysis(ctx, sid, basedOn, parts)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"manifest": digest})
}

// readParts reads a multipart upload whose part names are the paths of the analysis files.
func readParts(w http.ResponseWriter, r *http.Request) (map[string][]byte, error) {
	r.Body = http.MaxBytesReader(w, r.Body, maxAnalysisUpload+maxUploadFraming)
	mr, err := r.MultipartReader()
	if err != nil {
		return nil, fail(http.StatusBadRequest, "bad-upload", "the body must be multipart/form-data: %v", err)
	}
	allowed := []string{DerivedFingerprintsPath, DerivedAnomaliesPath, DerivedAdaptersPath, IndexUniquenessPath, IndexAnomaliesPath}
	parts := map[string][]byte{}
	left := int64(maxAnalysisUpload) // what the parts may still hold
	for {
		p, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, uploadErr(err)
		}
		name := p.FormName()
		if !slices.Contains(allowed, name) {
			return nil, fail(http.StatusBadRequest, "unknown-part", "part %q is not one of %s", name, strings.Join(allowed, ", "))
		}
		if _, dup := parts[name]; dup {
			return nil, fail(http.StatusBadRequest, "duplicate-part", "part %q appears twice", name)
		}
		data, err := io.ReadAll(io.LimitReader(p, left+1))
		if err != nil {
			return nil, uploadErr(err)
		}
		if left -= int64(len(data)); left < 0 {
			return nil, errAnalysisTooLarge()
		}
		parts[name] = data
	}
	if _, ok := parts[DerivedFingerprintsPath]; !ok {
		return nil, fail(http.StatusBadRequest, "missing-part", "%s is required", DerivedFingerprintsPath)
	}
	return parts, nil
}

func uploadErr(err error) error {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return errAnalysisTooLarge()
	}
	return fail(http.StatusBadRequest, "bad-upload", "%v", err)
}

func errAnalysisTooLarge() error {
	return fail(http.StatusRequestEntityTooLarge, "too-large", "the analysis exceeds %d bytes", maxAnalysisUpload)
}

// storeAnalysis validates and stores an upload made from the manifest basedOn, then reseals the
// bundle with it. The caller holds the session lock.
func (s *Service) storeAnalysis(ctx context.Context, sid, basedOn string, parts map[string][]byte) (string, error) {
	current, ok, err := s.st.BundleOf(ctx, sid)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", fail(http.StatusNotFound, "no-bundle", "no bundle for this session")
	}
	if current != basedOn {
		return "", fail(http.StatusConflict, "bundle-changed", "the bundle changed since %s; export %s and analyse it again", basedOn, current)
	}
	m, err := s.manifestAt(ctx, current)
	if err != nil {
		return "", err
	}
	invalid := func(format string, args ...any) error {
		return fail(http.StatusUnprocessableEntity, "invalid-analysis", format, args...)
	}

	// The sealed documents: canonical, of this session, of one suite, with compatible algorithms.
	algorithms := map[string]string{}
	if f, ok := fileEntry(m, NetworkDerivedPath); ok {
		data, err := s.st.Blobs().Get(ctx, f.SHA256)
		if err != nil {
			return "", err
		}
		var network struct {
			Algorithms map[string]string `json:"algorithms"`
		}
		if err := json.Unmarshal(data, &network); err != nil {
			return "", err
		}
		maps.Copy(algorithms, network.Algorithms)
	}
	analysis := store.Analysis{Algorithms: map[string]string{}, UploadedAt: s.now()}
	for _, path := range []string{DerivedFingerprintsPath, DerivedAnomaliesPath, DerivedAdaptersPath} {
		data, ok := parts[path]
		if !ok {
			continue
		}
		body, ok := bytes.CutSuffix(data, []byte("\n"))
		if canon, err := canonjson.Canonicalize(body); !ok || err != nil || !bytes.Equal(canon, body) {
			return "", invalid("%s is not canonical JSON followed by one line feed", path)
		}
		var doc derivedDoc
		if err := json.Unmarshal(body, &doc); err != nil {
			return "", invalid("%s: %v", path, err)
		}
		if doc.SessionID != m.SessionID {
			return "", invalid("%s has sessionId %q, the bundle %q", path, doc.SessionID, m.SessionID)
		}
		if doc.Suite == "" || (analysis.Suite != "" && doc.Suite != analysis.Suite) {
			return "", invalid("the documents must name one suite (%q, %q)", analysis.Suite, doc.Suite)
		}
		analysis.Suite = doc.Suite
		for k, v := range doc.Algorithms {
			if prev, ok := algorithms[k]; ok && prev != v {
				return "", invalid("algorithm %q is both %q and %q", k, prev, v)
			}
			algorithms[k], analysis.Algorithms[k] = v, v
		}
		digest, err := s.st.Blobs().Put(ctx, data)
		if err != nil {
			return "", err
		}
		analysis.Files = append(analysis.Files, store.AnalysisFile{Path: path, SHA256: digest, Bytes: int64(len(data))})
	}
	if prev, ok := algorithms["suite"]; ok && prev != analysis.Suite {
		return "", invalid("algorithm \"suite\" is both %q and %q", prev, analysis.Suite)
	}
	analysis.Algorithms["suite"] = analysis.Suite

	// The index parts, kept verbatim for the operator endpoints.
	for _, path := range []string{IndexUniquenessPath, IndexAnomaliesPath} {
		if data, ok := parts[path]; ok {
			if err := canonjson.Check(data); err != nil {
				return "", invalid("%s: %v", path, err)
			}
		}
	}
	if data, ok := parts[IndexUniquenessPath]; ok {
		trimmed := bytes.TrimSpace(data)
		if !json.Valid(trimmed) || (!bytes.HasPrefix(trimmed, []byte("{")) && string(trimmed) != "null") {
			return "", invalid("%s must be a JSON object or null", IndexUniquenessPath)
		}
		if analysis.Uniqueness, err = s.st.Blobs().Put(ctx, data); err != nil {
			return "", err
		}
	}
	if data, ok := parts[IndexAnomaliesPath]; ok {
		items, err := parseAnomalies(data)
		if err == nil {
			err = s.v.Validate(SchemaAnomalyPage, append(append([]byte(`{"next":null,"items":`), data...), '}'))
		}
		if err != nil {
			return "", invalid("%s: %v", IndexAnomaliesPath, err)
		}
		for i, a := range items {
			if a.SessionID != m.SessionID {
				return "", invalid("%s item %d has sessionId %q, the bundle %q", IndexAnomaliesPath, i, a.SessionID, m.SessionID)
			}
		}
		if len(items) > 0 {
			if analysis.Anomalies, err = s.st.Blobs().Put(ctx, data); err != nil {
				return "", err
			}
		}
	}

	if analysis.Inputs, err = AnalysisInputs(m); err != nil {
		return "", err
	}
	if err := s.st.SetAnalysis(ctx, sid, analysis); err != nil {
		return "", err
	}
	_, digest, err := s.rebuild(ctx, sid)
	return digest, err
}

func fileEntry(m *contract.BundleManifest, path string) (contract.FileEntry, bool) {
	i := slices.IndexFunc(m.Files, func(f contract.FileEntry) bool { return f.Path == path })
	if i < 0 {
		return contract.FileEntry{}, false
	}
	return m.Files[i], true
}

// anomalyItem holds the fields of a report-stats anomaly that the operator endpoint filters and
// sorts by; the item itself is served as uploaded.
type anomalyItem struct {
	SessionID  string `json:"sessionId"`
	ObservedAt string `json:"observedAt"`
	OS         string `json:"os"`
	Kind       string `json:"kind"`
	Severity   string `json:"severity"`
	at         time.Time
	raw        json.RawMessage
}

// parseAnomalies reads an index/anomalies.json array. Full validation against
// schemas/report-stats.schema.json ($defs/anomaly) follows once that schema is on main (#43).
func parseAnomalies(data []byte) ([]anomalyItem, error) {
	var raws []json.RawMessage
	if err := json.Unmarshal(data, &raws); err != nil {
		return nil, errors.New("must be a JSON array of anomalies")
	}
	items := make([]anomalyItem, len(raws))
	for i, raw := range raws {
		a := &items[i]
		if err := json.Unmarshal(raw, a); err != nil {
			return nil, err
		}
		t, err := time.Parse(time.RFC3339Nano, a.ObservedAt)
		switch {
		case err != nil:
			return nil, errors.New("observedAt must be an RFC 3339 time")
		case !slices.Contains(anomalyKinds, a.Kind), !slices.Contains(severities, a.Severity), !slices.Contains(osFamilies, a.OS):
			return nil, errors.New("kind, severity or os is not a report-stats value")
		}
		a.at, a.raw = t, raw
	}
	return items, nil
}

// handlePutStats stores a precomputed report-stats document.
func (s *Service) handlePutStats(w http.ResponseWriter, r *http.Request) {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxStatsBody))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			err = fail(http.StatusRequestEntityTooLarge, "too-large", "statistics exceed %d bytes", maxStatsBody)
		}
		s.adminErr(w, r, err)
		return
	}
	var doc struct {
		Window struct {
			From string `json:"from"`
			To   string `json:"to"`
		} `json:"window"`
		Fingerprint struct {
			ID string `json:"id"`
		} `json:"fingerprint"`
		MinCount int `json:"minCount"`
	}
	if err := canonjson.Check(data); err != nil {
		s.adminErr(w, r, fail(http.StatusBadRequest, "bad-stats", "%v", err))
		return
	}
	if err := s.v.Validate(SchemaReportStats, data); err != nil {
		s.adminErr(w, r, fail(http.StatusBadRequest, "bad-stats", "not report statistics: %v", err))
		return
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		s.adminErr(w, r, fail(http.StatusBadRequest, "bad-stats", "%v", err))
		return
	}
	key := store.StatsKey{Fingerprint: doc.Fingerprint.ID, MinCount: doc.MinCount, From: doc.Window.From, To: doc.Window.To}
	if err := checkStatsKey(key); err != nil {
		s.adminErr(w, r, err)
		return
	}
	if err := s.st.PutStats(r.Context(), key, data); err != nil {
		s.adminErr(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func checkStatsKey(k store.StatsKey) error {
	from, ferr := time.Parse(time.DateOnly, k.From)
	to, terr := time.Parse(time.DateOnly, k.To)
	switch {
	case !slices.Contains(fingerprintIDs, k.Fingerprint):
		return fail(http.StatusBadRequest, "bad-parameter", "fingerprint must be one of %s", strings.Join(fingerprintIDs, ", "))
	case k.MinCount < 2:
		return fail(http.StatusBadRequest, "bad-parameter", "minCount must be at least 2")
	case ferr != nil || terr != nil || to.Before(from):
		return fail(http.StatusBadRequest, "bad-parameter", "the window must be two ISO dates, from not after to")
	}
	return nil
}

// handleStats serves a stored statistics window: the newest one by default, or exactly the one
// asked for. Windows computed on demand are not offered yet.
func (s *Service) handleStats(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	q := r.URL.Query()
	key := store.StatsKey{Fingerprint: cmpOr(q.Get("fingerprint"), "browserFP"), MinCount: 10, From: q.Get("from"), To: q.Get("to")}
	if v := q.Get("minCount"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil {
			s.adminErr(w, r, fail(http.StatusBadRequest, "bad-parameter", "minCount must be an integer"))
			return
		}
		key.MinCount = n
	}
	if key.From == "" && key.To == "" {
		if !slices.Contains(fingerprintIDs, key.Fingerprint) {
			s.adminErr(w, r, checkStatsKey(key))
			return
		}
		latest, ok, err := s.st.LatestStats(ctx, key.Fingerprint, key.MinCount)
		if err != nil {
			s.adminErr(w, r, err)
			return
		}
		if !ok {
			status, detail := http.StatusNotFound, "no statistics have been computed yet"
			if q.Has("minCount") {
				status, detail = http.StatusBadRequest, "no precomputed statistics for this minCount"
			}
			s.adminErr(w, r, fail(status, "no-stats", "%s", detail))
			return
		}
		key = latest
	} else if err := checkStatsKey(key); err != nil {
		s.adminErr(w, r, err)
		return
	}
	doc, ok, err := s.st.Stats(ctx, key)
	if err == nil && !ok {
		err = fail(http.StatusBadRequest, "not-precomputed", "only precomputed windows are served: the latest complete 30-day window at minCount 10")
	}
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Write(doc)
}

func cmpOr(v, def string) string {
	if v == "" {
		return def
	}
	return v
}

type anomalyCursor struct {
	At    time.Time `json:"at"`
	SID   string    `json:"sid"`
	Index int       `json:"i"`
}

// handleAnomalies filters, sorts (newest first, then by session id) and pages the anomalies that
// the analysis worker uploaded: by default for the sessions whose visitor opted in to the research
// dataset, or for every session still kept (Config.AnomaliesScope).
func (s *Service) handleAnomalies(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	q := r.URL.Query()
	limit, err := intParam(r, "limit", 20, 1, 100)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	osF, kindF, sevF := q.Get("os"), q.Get("kind"), q.Get("severity")
	if (osF != "" && !slices.Contains(osFamilies, osF)) || (kindF != "" && !slices.Contains(anomalyKinds, kindF)) ||
		(sevF != "" && !slices.Contains(severities, sevF)) {
		s.adminErr(w, r, fail(http.StatusBadRequest, "bad-parameter", "os, kind or severity is not a report-stats value"))
		return
	}
	var after *anomalyCursor
	if c := q.Get("cursor"); c != "" {
		raw, err := base64.RawURLEncoding.DecodeString(c)
		after = &anomalyCursor{}
		if err != nil || json.Unmarshal(raw, after) != nil {
			s.adminErr(w, r, fail(http.StatusBadRequest, "bad-cursor", "cursor is not a cursor of this listing"))
			return
		}
	}

	type row struct {
		item  anomalyItem
		index int
	}
	var rows []row
	sids, err := s.st.AnomalySessions(ctx)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	for _, sid := range sids {
		a, ok, err := s.st.Analysis(ctx, sid)
		if err != nil {
			s.adminErr(w, r, err)
			return
		}
		if !ok || a.Anomalies == "" {
			_ = s.st.ForgetAnomalySession(ctx, sid)
			continue
		}
		if s.cfg.AnomaliesScope == AnomaliesContributed {
			if contributes, err := s.st.Contribution(ctx, sid); err != nil {
				s.adminErr(w, r, err)
				return
			} else if !contributes {
				continue
			}
		}
		data, err := s.st.Blobs().Get(ctx, a.Anomalies)
		if err != nil {
			s.adminErr(w, r, err)
			return
		}
		items, err := parseAnomalies(data)
		if err != nil {
			s.log.Warn("stored anomalies are invalid", "sid", sid, "err", err)
			continue
		}
		for i, it := range items {
			if (osF == "" || it.OS == osF) && (kindF == "" || it.Kind == kindF) && (sevF == "" || it.Severity == sevF) {
				rows = append(rows, row{item: it, index: i})
			}
		}
	}
	order := func(at time.Time, sid string, index int, c anomalyCursor) int {
		if d := c.At.Compare(at); d != 0 {
			return d // newest first
		}
		if d := strings.Compare(sid, c.SID); d != 0 {
			return d
		}
		return index - c.Index
	}
	slices.SortFunc(rows, func(a, b row) int {
		return order(a.item.at, a.item.SessionID, a.index, anomalyCursor{At: b.item.at, SID: b.item.SessionID, Index: b.index})
	})
	start := 0
	if after != nil {
		start = len(rows)
		for i, rw := range rows {
			if order(rw.item.at, rw.item.SessionID, rw.index, *after) > 0 {
				start = i
				break
			}
		}
	}
	page := rows[start:min(start+limit, len(rows))]
	items := make([]json.RawMessage, len(page))
	for i, rw := range page {
		items[i] = rw.item.raw
	}
	var next any
	if start+len(page) < len(rows) {
		last := page[len(page)-1]
		c, _ := json.Marshal(anomalyCursor{At: last.item.at, SID: last.item.SessionID, Index: last.index})
		next = base64.RawURLEncoding.EncodeToString(c)
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "next": next})
}
