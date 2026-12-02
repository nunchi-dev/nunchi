package ingest

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/ingest/ipintel"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// The demo API (docs/specs/demo-api.md of #43): the public /v1 endpoints that the demo page calls
// with credentials. Each finds its session by the cookie token alone and never takes a session id
// from the request.

const (
	// FirstPartyCookie holds the long-lived first-party visitor id, issued only to visitors who opt
	// in to the research dataset (storage.persistence-audit's firstPartyId).
	FirstPartyCookie = "nunchi_vid"
	// FirstPartyKind is the observation kind of the visitor id a session's request carried.
	FirstPartyKind = "first-party"
	// RevisitAlgorithm is the comparison of re-visit tests in this version.
	RevisitAlgorithm = "revisit-layers-v1"
	revisitFor       = 15 * time.Minute
)

var (
	revisitIDRE    = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)
	firstPartyIDRE = regexp.MustCompile(`^v_[0-9a-f]{32}$`)
	layerNames     = []string{"browserFP", "deviceFP", "networkFP"}
)

func (s *Service) registerDemo(mux *http.ServeMux) {
	mux.Handle("GET /v1/report", s.demo(s.handleReport))
	mux.Handle("PUT /v1/report/contribution", s.demo(s.handleContribution))
	mux.Handle("DELETE /v1/report", s.demo(s.handleDeleteReport))
	mux.Handle("POST /v1/revisit-tests", s.demo(s.handleCreateRevisit))
	mux.Handle("GET /v1/revisit-tests/{testId}/result", s.demo(s.handleRevisitResult))
	mux.HandleFunc("OPTIONS /v1/", s.handleDemoPreflight)
}

// demoHeaders sets the response headers of every demo answer and the CORS headers for an allowed
// origin (exact origins only, never "*").
func (s *Service) demoHeaders(w http.ResponseWriter, r *http.Request) bool {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
	h.Add("Vary", "Origin")
	origin := r.Header.Get("Origin")
	allowed := origin != "" && slices.Contains(s.cfg.AllowedOrigins, origin)
	if allowed {
		h.Set("Access-Control-Allow-Origin", origin)
		h.Set("Access-Control-Allow-Credentials", "true")
	}
	return allowed
}

func (s *Service) handleDemoPreflight(w http.ResponseWriter, r *http.Request) {
	demoPath := strings.HasPrefix(r.URL.Path, "/v1/report") || strings.HasPrefix(r.URL.Path, "/v1/revisit-tests")
	if s.demoHeaders(w, r) && demoPath { // operator endpoints never answer the demo's origin
		h := w.Header()
		h.Set("Access-Control-Allow-Methods", "GET, PUT, POST, DELETE")
		h.Set("Access-Control-Allow-Headers", "Content-Type")
		h.Set("Access-Control-Max-Age", "600")
	}
	w.WriteHeader(http.StatusNoContent)
}

// demo wraps a demo handler: response headers, the CSRF checks of state-changing requests (an
// allowed Origin and a JSON body, which forces a preflight across origins), and the session of the
// cookie ("" when the cookie names none).
func (s *Service) demo(next func(http.ResponseWriter, *http.Request, string)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		allowed := s.demoHeaders(w, r)
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			if !allowed {
				writeProblem(w, http.StatusForbidden, "origin-not-allowed", "a state-changing request needs an Origin on the allowlist")
				return
			}
			if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
				writeProblem(w, http.StatusUnsupportedMediaType, "unsupported-media-type", "the request must be application/json")
				return
			}
		}
		sid, _, err := s.sessionFromCookie(r)
		if err != nil {
			s.adminErr(w, r, err)
			return
		}
		next(w, r, sid)
	})
}

func writeDemoJSON(w http.ResponseWriter, status int, v any) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		writeProblem(w, http.StatusInternalServerError, "internal", "")
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	w.Write(buf.Bytes())
}

// limit applies a per-session demo limit and answers 429 with Retry-After when it is exceeded.
func (s *Service) limit(w http.ResponseWriter, r *http.Request, name, sid string, max int) bool {
	if s.allow(r.Context(), name, sid, max) {
		return true
	}
	w.Header().Set("Retry-After", strconv.Itoa(int(s.cfg.Rates.Window.Seconds())))
	writeProblem(w, http.StatusTooManyRequests, "rate-limited", "too many requests for this session")
	return false
}

var errNoSession = fail(http.StatusNotFound, "no-session", "no session for this cookie, or its data was deleted")

func (s *Service) handleReport(w http.ResponseWriter, r *http.Request, sid string) {
	if sid == "" {
		s.adminErr(w, r, errNoSession)
		return
	}
	if !s.limit(w, r, "report-poll", sid, s.cfg.Rates.ReportPerSession) {
		return
	}
	report, found, err := s.buildReport(r.Context(), sid)
	if err == nil && !found {
		err = errNoSession
	}
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	writeDemoJSON(w, http.StatusOK, report)
}

// readDemoBody reads a small JSON body exactly into v: unknown members are an error.
func readDemoBody(r *http.Request, v any) error {
	data, err := io.ReadAll(io.LimitReader(r.Body, 4<<10))
	if err != nil {
		return fail(http.StatusBadRequest, "bad-request", "%v", err)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil || dec.More() {
		return fail(http.StatusBadRequest, "bad-request", "the body is not the expected JSON object")
	}
	return nil
}

func (s *Service) handleContribution(w http.ResponseWriter, r *http.Request, sid string) {
	ctx := r.Context()
	if sid == "" {
		s.adminErr(w, r, errNoSession)
		return
	}
	if !s.limit(w, r, "demo", sid, s.cfg.Rates.DemoPerSession) {
		return
	}
	var body struct {
		Contribute *bool `json:"contribute"`
	}
	if err := readDemoBody(r, &body); err != nil || body.Contribute == nil {
		s.adminErr(w, r, fail(http.StatusBadRequest, "bad-request", `the body must be {"contribute": true} or {"contribute": false}`))
		return
	}
	if err := s.setContribution(ctx, sid, *body.Contribute); err != nil {
		s.adminErr(w, r, err)
		return
	}
	cookie := &http.Cookie{Name: FirstPartyCookie, Path: "/", HttpOnly: true, SameSite: s.cfg.CookieSameSite,
		Secure: s.cfg.SecureCookie || r.TLS != nil || s.cfg.CookieSameSite == http.SameSiteNoneMode, MaxAge: -1}
	if *body.Contribute {
		cookie.Value, cookie.MaxAge = store.NewID("v"), int(s.cfg.RetentionContributed.Seconds())
		if c, err := r.Cookie(FirstPartyCookie); err == nil && firstPartyIDRE.MatchString(c.Value) {
			cookie.Value = c.Value // keep the visitor's id
		}
	}
	http.SetCookie(w, cookie)
	state, stored, err := s.storageState(ctx, sid)
	if err == nil && !stored {
		err = errNoSession
	}
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	writeDemoJSON(w, http.StatusOK, state)
}

// setContribution records the visitor's opt-in or opt-out: the retention follows it (30 days, or
// back to the visit's hour), the bundle is resealed with the new retainUntil, and the bundle feed
// gets a contribution item.
func (s *Service) setContribution(ctx context.Context, sid string, contributes bool) error {
	unlock := s.lockSession(sid)
	defer unlock()
	sess, ok, err := s.st.Session(ctx, sid)
	if err == nil && !ok {
		_, ok, err = s.st.RetainUntil(ctx, sid)
	}
	if err != nil {
		return err
	}
	if !ok {
		return errNoSession
	}
	if err := s.st.SetContribution(ctx, sid, contributes); err != nil {
		return err
	}
	_, digest, err := s.rebuild(ctx, sid)
	if err != nil {
		return err
	}
	if digest == "" && !sess.CreatedAt.IsZero() { // no evidence yet: only the retention changes
		if err := s.scheduleRetention(ctx, sid, sess.CreatedAt); err != nil {
			return err
		}
	}
	item := store.FeedItem{SID: sid, Type: store.FeedContribution, Contributes: contributes}
	if digest != "" {
		item.Manifest = &digest
	}
	if err := s.st.AppendFeed(ctx, item); err != nil {
		s.log.Error("append a contribution item to the bundle feed", "sid", sid, "err", err)
	}
	s.changes.broadcast()
	return nil
}

func (s *Service) handleDeleteReport(w http.ResponseWriter, r *http.Request, sid string) {
	if sid != "" {
		if !s.limit(w, r, "demo", sid, s.cfg.Rates.DemoPerSession) {
			return
		}
		if err := s.DeleteSession(r.Context(), sid); err != nil {
			s.adminErr(w, r, err)
			return
		}
	}
	for _, name := range []string{s.cfg.CookieName, FirstPartyCookie} {
		http.SetCookie(w, &http.Cookie{Name: name, Path: "/", HttpOnly: true, MaxAge: -1, SameSite: s.cfg.CookieSameSite,
			Secure: s.cfg.SecureCookie || r.TLS != nil || s.cfg.CookieSameSite == http.SameSiteNoneMode})
	}
	state, _, _ := s.storageState(r.Context(), "")
	writeDemoJSON(w, http.StatusOK, state)
}

// ── Re-visit tests ──────────────────────────────────────────────────────────────────────────────

// printOf is a session's fingerprint as a re-visit test compares it.
type printOf struct {
	layers                    map[string]store.LayerPrint
	signals                   map[string]store.SignalPrint
	ip, prefix, userAgent, os string
}

// fingerprint reads the comparable parts of a session's analysis; ok is false while it is not
// computed.
func (s *Service) fingerprint(ctx context.Context, sid string) (printOf, bool, error) {
	var p printOf
	analysis, err := s.analysisFor(ctx, sid)
	if err != nil || analysis == nil {
		return p, false, err
	}
	layers := sub(analysis.fingerprints, "layers")
	if layers == nil {
		return p, false, nil
	}
	p.layers = map[string]store.LayerPrint{}
	for _, name := range layerNames {
		l := sub(layers, name)
		if l == nil {
			continue
		}
		algo, _ := str(l, "algo")
		lp := store.LayerPrint{Algo: algo, Missing: []string{}}
		for _, m := range list(l, "missing") {
			if text, ok := m.(string); ok {
				lp.Missing = append(lp.Missing, text)
			} else {
				data, _ := json.Marshal(m)
				lp.Missing = append(lp.Missing, string(data))
			}
		}
		slices.Sort(lp.Missing)
		if v, ok := str(l, "value"); ok {
			lp.Value = &v
		}
		p.layers[name] = lp
	}
	p.signals = map[string]store.SignalPrint{}
	for id, v := range sub(analysis.fingerprints, "signals") {
		entry, _ := v.(map[string]any)
		window := sub(entry, "window")
		hash, hasHash := str(window, "hash")
		norm, _ := str(window, "norm")
		version, _ := num(window, "v")
		if hasHash && window["ok"] != false {
			p.signals[id] = store.SignalPrint{Hash: hash, Norm: norm, V: int(version)}
		}
	}
	if ev, err := s.evidence(ctx, sid); err != nil {
		return p, false, err
	} else if ev != nil {
		ip := ev.records[ipintel.Signal]
		p.ip, _ = str(ip, "ip")
		p.prefix, _ = str(ip, "prefix")
		if nav, rec, has := ev.clientRaw("env.navigator"); has && rec.OK {
			p.userAgent, _ = str(nav, "userAgent")
			uach, _, _ := ev.clientRaw("env.uach")
			platform, _ := str(uach, "platform")
			p.os = osFamily(platform, p.userAgent)
		}
	}
	return p, true, nil
}

func digestOf(v string) string {
	if v == "" {
		return ""
	}
	return store.Digest([]byte(v))
}

func (s *Service) handleCreateRevisit(w http.ResponseWriter, r *http.Request, sid string) {
	ctx := r.Context()
	if sid == "" {
		s.adminErr(w, r, errNoSession)
		return
	}
	if !s.limit(w, r, "demo", sid, s.cfg.Rates.DemoPerSession) {
		return
	}
	var body struct{}
	if err := readDemoBody(r, &body); err != nil {
		s.adminErr(w, r, fail(http.StatusBadRequest, "bad-request", "the body must be {}"))
		return
	}
	until, stored, err := s.st.RetainUntil(ctx, sid)
	if err == nil && !stored {
		err = errNoSession
	}
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	p, ready, err := s.fingerprint(ctx, sid)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	now := s.now()
	expires := now.Add(revisitFor)
	if until.Before(expires) { // never past the session's retention
		expires = until
	}
	if !ready || !expires.After(now) {
		s.adminErr(w, r, fail(http.StatusConflict, "fingerprint-not-ready", "the session's fingerprint is not computed yet"))
		return
	}
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		s.adminErr(w, r, err)
		return
	}
	test := store.RevisitTest{
		ID: base64.RawURLEncoding.EncodeToString(raw[:]), CreatedAt: now, ExpiresAt: expires, Layers: p.layers, Signals: p.signals,
		SessionDigest: digestOf(sid), IPDigest: digestOf(p.ip), PrefixDigest: digestOf(p.prefix), UADigest: digestOf(p.userAgent),
	}
	if err := s.st.SaveRevisit(ctx, sid, test); err != nil {
		s.adminErr(w, r, err)
		return
	}
	writeDemoJSON(w, http.StatusCreated, object{"testId": test.ID, "createdAt": formatTime(test.CreatedAt), "expiresAt": formatTime(test.ExpiresAt)})
}

func (s *Service) handleRevisitResult(w http.ResponseWriter, r *http.Request, sid string) {
	ctx := r.Context()
	if sid == "" {
		s.adminErr(w, r, errNoSession)
		return
	}
	if !s.limit(w, r, "demo", sid, s.cfg.Rates.DemoPerSession) {
		return
	}
	id := r.PathValue("testId")
	saved, state := store.RevisitTest{}, store.RevisitUnknown
	var err error
	if revisitIDRE.MatchString(id) {
		if saved, state, err = s.st.Revisit(ctx, id); err != nil {
			s.adminErr(w, r, err)
			return
		}
	}
	switch state {
	case store.RevisitUnknown:
		s.adminErr(w, r, fail(http.StatusNotFound, "unknown-test", "no re-visit test with this id"))
		return
	case store.RevisitExpired:
		s.adminErr(w, r, fail(http.StatusGone, "test-expired", "the re-visit test expired and its fingerprint is deleted"))
		return
	}
	current, ready, err := s.fingerprint(ctx, sid)
	if err != nil {
		s.adminErr(w, r, err)
		return
	}
	if !ready {
		s.adminErr(w, r, fail(http.StatusConflict, "fingerprint-not-ready", "this session's fingerprint is not computed yet"))
		return
	}
	writeDemoJSON(w, http.StatusOK, s.compareRevisit(ctx, saved, current, sid))
}

// compareRevisit is revisit-layers-v1 (W5): each layer is same or different when both visits used
// the same algorithm and lack the same components, else unknown; the outcome follows browserFP,
// then deviceFP.
func (s *Service) compareRevisit(ctx context.Context, saved store.RevisitTest, current printOf, sid string) object {
	layers := object{}
	for _, name := range layerNames {
		a, okA := saved.Layers[name]
		b, okB := current.layers[name]
		verdict := "unknown"
		if okA && okB && a.Algo == b.Algo && slices.Equal(a.Missing, b.Missing) && a.Value != nil && b.Value != nil {
			verdict = "different"
			if *a.Value == *b.Value {
				verdict = "same"
			}
		}
		layers[name] = verdict
	}
	outcome := "new-visitor"
	switch {
	case layers["browserFP"] == "same":
		outcome = "same-visitor"
	case layers["deviceFP"] == "same":
		outcome = "probable-link"
	}
	matched, differing := []string{}, []string{}
	for id, a := range saved.Signals {
		if b, ok := current.signals[id]; ok && a.Norm == b.Norm && a.V == b.V {
			if a.Hash == b.Hash {
				matched = append(matched, id)
			} else {
				differing = append(differing, id)
			}
		}
	}
	strength := s.signalEntropy(ctx, current.os)
	byStrength := func(a, b string) int {
		if d := strength[b] - strength[a]; d != 0 {
			if d > 0 {
				return 1
			}
			return -1
		}
		return strings.Compare(a, b)
	}
	slices.SortFunc(matched, byStrength)
	slices.SortFunc(differing, byStrength)
	return object{
		"testId": saved.ID, "algorithm": RevisitAlgorithm, "outcome": outcome, "layers": layers,
		"score": nil, "thresholds": nil, "elapsedSeconds": max(0, s.now().Sub(saved.CreatedAt).Seconds()),
		"changed": object{
			"ip": saved.IPDigest != digestOf(current.ip), "ipPrefix": saved.PrefixDigest != digestOf(current.prefix),
			"storageCleared": saved.SessionDigest != digestOf(sid), "privateMode": nil,
			"userAgent": saved.UADigest != digestOf(current.userAgent),
		},
		"matchedSignals": matched, "differingSignals": differing,
	}
}

// signalEntropy reads each signal's entropy for an OS from the latest statistics (browserFP,
// minCount 10); without statistics every signal weighs the same and the order is by id.
func (s *Service) signalEntropy(ctx context.Context, os string) map[string]float64 {
	out := map[string]float64{}
	key, ok, err := s.st.LatestStats(ctx, "browserFP", 10)
	if err != nil || !ok {
		return out
	}
	data, ok, err := s.st.Stats(ctx, key)
	if err != nil || !ok {
		return out
	}
	var doc struct {
		Signals []struct {
			Signal string `json:"signal"`
			ByOS   []struct {
				OS          string  `json:"os"`
				EntropyBits float64 `json:"entropyBits"`
			} `json:"byOs"`
		} `json:"signals"`
	}
	if json.Unmarshal(data, &doc) != nil {
		return out
	}
	for _, sig := range doc.Signals {
		for _, row := range sig.ByOS {
			if row.OS == os {
				out[sig.Signal] = row.EntropyBits
			}
		}
	}
	return out
}
