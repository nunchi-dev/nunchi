package ingest

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/ingest/ipintel"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

const mib = 1 << 20

// Limits are the ingest size limits (docs/specs/collect-payload.md, PAYLOAD_LIMITS in the SDK).
type Limits struct {
	MaxCompressedBody int64
	MaxBody           int64
	MaxSignals        int
	MaxSkipped        int
	MaxBlobs          int
	MaxRawRuns        int
	MaxInlineBlob     int64
	MaxUploadBlob     int64
	// MaxValues bounds the JSON values of a payload (payloadPeek.values), and so the memory that
	// parsing it takes. The SDK's full payload holds about 20,000; with the 15,000 voices that a
	// Linux Firefox may have, about 110,000.
	MaxValues int64
	// MaxString bounds the strings of a payload that are no measurements (checkStrings).
	MaxString int
	// MaxPlanBody bounds plan requests, which carry only an environment summary.
	MaxPlanBody int64
	// A session holds at most MaxSessionSegments payloads whose bodies count MaxSessionBytes in
	// all, and MaxSessionConns bound connections: every rebuild re-reads them. MaxBody and
	// MaxSessionBytes count a body at the larger of its decompressed size and the size of its
	// canonical form, measured before anything is written (docs/specs/collect-payload.md,
	// "Limits"); uploaded blobs do not count. Zero selects the default.
	MaxSessionSegments int
	MaxSessionBytes    int64
	MaxSessionConns    int
}

// DefaultLimits returns the contract limits.
func DefaultLimits() Limits {
	return Limits{
		MaxCompressedBody: 4 * mib, MaxBody: 16 * mib, MaxSignals: 512, MaxSkipped: 512, MaxBlobs: 128,
		MaxRawRuns: 16, MaxInlineBlob: 4 * mib, MaxUploadBlob: 16 * mib, MaxPlanBody: 8 << 10, MaxValues: 400_000, MaxString: 256,
		MaxSessionSegments: 64, MaxSessionBytes: 16 * mib, MaxSessionConns: 128,
	}
}

// DefaultRetention is the retention of a session whose visitor did not opt in: retention when it
// is set, else one hour for visitor bundles and the contributed retention (30 days by default)
// for lab and synthetic ones.
func DefaultRetention(origin string, retention, contributed time.Duration) time.Duration {
	switch {
	case retention > 0:
		return retention
	case cmp.Or(origin, "visitor") == "visitor":
		return time.Hour
	case contributed > 0:
		return contributed
	}
	return 30 * 24 * time.Hour
}

// Rates are per-window request limits (docs/specs/dedup.md, "Abuse limits"). Zero disables a limit.
type Rates struct {
	Window            time.Duration
	PlanPerSession    int
	PayloadPerSession int
	BlobPerSession    int
	// Per client prefix (/24 for IPv4, /48 for IPv6).
	SessionPerPrefix int
	PlanPerPrefix    int
	PayloadPerPrefix int
	// What a client prefix does in this process (turn.go): the requests it makes in a minute, the
	// bytes that they hold at once, and the time that its turns take in a minute.
	RequestsPerPrefix int
	HeldPerPrefix     int64
	TimePerPrefix     time.Duration
	// The probes of a client prefix (probes.go): the requests for probe resources that it makes in
	// a minute, the observations of the sessions it started that are stored in a minute, both in
	// this process, and the bytes of these observations per StoredWindow.
	ProbeRequestsPerPrefix int
	ObservationsPerPrefix  int
	ObservedPerPrefix      int64
	// KeptPerPrefix bounds the bytes that the sessions of a client prefix keep in the store once
	// their visitors opt in (kept.go), per RetentionContributed: the store holds these in memory
	// for all of that time.
	KeptPerPrefix int64
	// The connections of a client prefix: that are open at once in this process, that it opens in
	// a minute (AdmitConn), and the bytes of their captures per StoredWindow (AdmitCapture). A
	// visit has at most two over TCP, which end 30 s after it (front), so visits reach
	// SessionPerPrefix first, also when all of a minute's come at once. With HTTP/3 and the resolver
	// probe it has up to four, and the visits of one moment reach ConnsPerPrefix first
	// (docs/specs/server-api.md, "Rates").
	ConnsPerPrefix    int
	NewConnsPerPrefix int
	CapturedPerPrefix int64
	// StoredPerPrefix bounds the bytes a client prefix makes the server store per StoredWindow:
	// the stored bytes of its payloads and the bytes of its uploads. The per-session limits bound
	// one session; this bounds what the sessions of one network add together, and with the
	// retention, the space their evidence holds. A refused request is answered 429 with a
	// Retry-After that runs to the end of the window.
	StoredPerPrefix int64
	StoredWindow    time.Duration
	// Demo API, per session: report polls (about 120 a minute) and the other calls.
	ReportPerSession int
	DemoPerSession   int
	// SessionPerSession limits how often one session is resumed with POST /session.
	SessionPerSession int
}

// DefaultRates returns the specified per-session limits and generous per-prefix limits.
func DefaultRates() Rates {
	return Rates{
		Window: time.Minute, PlanPerSession: 10, PayloadPerSession: 20, BlobPerSession: 128,
		SessionPerPrefix: 600, PlanPerPrefix: 1200, PayloadPerPrefix: 2400,
		RequestsPerPrefix: 12_000, HeldPerPrefix: 64 * mib, TimePerPrefix: 30 * time.Second,
		ProbeRequestsPerPrefix: 60_000, ObservationsPerPrefix: 30_000, ObservedPerPrefix: 128 * mib, KeptPerPrefix: 128 * mib,
		ConnsPerPrefix: 1536, NewConnsPerPrefix: 2400, CapturedPerPrefix: 256 * mib,
		StoredPerPrefix: 1024 * mib, StoredWindow: time.Hour,
		ReportPerSession: 120, DemoPerSession: 30, SessionPerSession: 30,
	}
}

// Config configures the ingest service.
type Config struct {
	// Origin is the bundle origin: "visitor", "lab" or "synthetic".
	Origin string
	// Env is the environment spec (JSON) written into lab and synthetic manifests.
	Env json.RawMessage
	// Retention is how long a session's data is kept after the session started, unless its visitor
	// opted in to the research dataset: one hour by default for visitor bundles (a demo visit, long
	// enough for the report and a re-visit test), 30 days for lab and synthetic ones.
	Retention time.Duration
	// RetentionContributed applies once the visitor opted in (default 30 days). Neither may
	// exceed the store's RetainTTL.
	RetentionContributed time.Duration
	// BlobGrace keeps a blob that no bundle references for this long after it was last stored
	// (default one hour), so uploads and captures on their way to a bundle survive collection.
	BlobGrace time.Duration
	// Probes gives the parameters of the active probes that the server runs, which its plans carry.
	Probes Probes
	// AltSvc is the Alt-Svc header that offers HTTP/3, of a server that speaks it (http3.go).
	AltSvc string
	// Server identifies this build in manifests.
	Server contract.Build
	// Signer signs bundle Merkle roots; nil leaves bundles unsigned.
	Signer *bundle.Signer
	// ReplayMode accepts replayed payloads (X-Nunchi-Replay: 1 from loopback clients) with their
	// stored sid and nonce and their original receivedAt (docs/specs/evidence-bundle.md, "Ingest
	// replay mode"). Live requests always need a nonce issued by POST /session: nonces travel in DNS
	// names and probe URLs, so an unissued nonce could bind evidence to someone else's session.
	// nunchi-server enables replay mode only on loopback listeners.
	ReplayMode bool
	// CookieName is the session cookie (default nunchi_sid). It holds the session's secret token,
	// never the public session id. SecureCookie adds Secure on cleartext listeners too (TLS
	// responses always have it); CookieSameSite defaults to Lax, and None (an API on another site
	// than the page) implies Secure.
	CookieName     string
	SecureCookie   bool
	CookieSameSite http.SameSite
	// IPIntel looks up the resolver address of the DNS probe for the report; IPAttribution lists the
	// credits the configured IP data sources require, which the report shows with the network layer.
	IPIntel       IPLookup
	IPAttribution []Attribution
	// AnomaliesScope selects the sessions /v1/anomalies lists: "contributed" (default: only
	// visitors who opted in to the research dataset) or "retained" (every session still kept).
	AnomaliesScope string
	// AllowedOrigins enables CORS with credentials for these origins (exact match).
	AllowedOrigins []string
	// StatsOrigins lets pages of these origins (exact match) read GET /v1/stats on the admin
	// listener, without credentials beyond its bearer token. Empty (the default) keeps the admin
	// listener closed to every page of another origin; no other admin route opens to them.
	StatsOrigins []string
	// StatsToken, when set, is a bearer token that reads GET /v1/stats on the admin listener and no
	// other admin route: the one for a dashboard's page to hold. Empty (the default): none.
	StatsToken string
	Limits     Limits
	Rates      Rates
	// PlanTTL sets expiresAt of plans (default 5 minutes); LockTTL their lockTtlMs (15 s).
	PlanTTL time.Duration
	LockTTL time.Duration
	// IndexDir, when set, receives one file per session holding the digest of its latest
	// manifest, so bundles can be exported from the data directory after the correlation state
	// has expired.
	IndexDir string
	Logger   *slog.Logger
	// Now overrides the clock in tests.
	Now func() time.Time
}

// Service serves the collection API and assembles evidence bundles.
type Service struct {
	cfg       Config
	st        *store.Store
	v         *Validator
	log       *slog.Logger
	eligible  []contract.SignalMeta
	registry  map[string]contract.SignalMeta
	networks  *networks // what each network has under way (turn.go)
	parsing   *gate     // of the JSON values that are parsed at once
	choices   choices   // of visitors, on their way (demo.go)
	rebuildMu sync.Mutex
	rebuilds  map[string]*rebuildLock
	boundMu   sync.Mutex
	bound     map[string]map[string]binding // connID → sid
	// reserved is the room that payloads on their way take in their sessions (reserveRoom).
	roomMu   sync.Mutex
	reserved map[string]roomUse
	// derivedCache caches deriveConn by a connection's captures.
	derivedCache boundedCache[ConnDerived]
	views        viewCache // of what the report shows of a session
	changes      notifier  // wakes long polls of the admin API
	tagKey       [32]byte  // of the network tags on the pending list (networkTag)
}

// New returns a Service over st.
func New(cfg Config, st *store.Store) (*Service, error) {
	v, err := NewValidator()
	if err != nil {
		return nil, err
	}
	if cfg.Origin == "" {
		cfg.Origin = "visitor"
	}
	if cfg.RetentionContributed <= 0 {
		cfg.RetentionContributed = 30 * 24 * time.Hour
	}
	cfg.Retention = DefaultRetention(cfg.Origin, cfg.Retention, cfg.RetentionContributed)
	if keep := st.Options().RetainTTL; cfg.Retention > keep || cfg.RetentionContributed > keep {
		return nil, fmt.Errorf("ingest: retention %v / %v exceeds the store's RetainTTL %v", cfg.Retention, cfg.RetentionContributed, keep)
	}
	if cfg.BlobGrace <= 0 {
		cfg.BlobGrace = time.Hour
	}
	if _, err := st.StateEpoch(context.Background()); err != nil { // blob collection waits from here
		return nil, err
	}
	if cfg.CookieSameSite == 0 {
		cfg.CookieSameSite = http.SameSiteLaxMode
	}
	switch cfg.AnomaliesScope {
	case "":
		cfg.AnomaliesScope = AnomaliesContributed
	case AnomaliesContributed, AnomaliesRetained:
	default:
		return nil, fmt.Errorf("ingest: anomalies scope %q is neither %s nor %s", cfg.AnomaliesScope, AnomaliesContributed, AnomaliesRetained)
	}
	if cfg.CookieName == "" {
		cfg.CookieName = "nunchi_sid"
	}
	if cfg.Limits == (Limits{}) {
		cfg.Limits = DefaultLimits()
	}
	def := DefaultLimits()
	cfg.Limits.MaxValues = cmp.Or(cfg.Limits.MaxValues, def.MaxValues)
	cfg.Limits.MaxString = cmp.Or(cfg.Limits.MaxString, def.MaxString)
	cfg.Limits.MaxBody = cmp.Or(cfg.Limits.MaxBody, def.MaxBody)
	cfg.Limits.MaxSessionSegments = cmp.Or(cfg.Limits.MaxSessionSegments, def.MaxSessionSegments)
	cfg.Limits.MaxSessionBytes = cmp.Or(cfg.Limits.MaxSessionBytes, def.MaxSessionBytes)
	cfg.Limits.MaxSessionConns = cmp.Or(cfg.Limits.MaxSessionConns, def.MaxSessionConns)
	if cfg.Rates == (Rates{}) {
		cfg.Rates = DefaultRates()
	}
	if cfg.Rates.Window <= 0 {
		cfg.Rates.Window = time.Minute
	}
	if cfg.Rates.StoredWindow <= 0 {
		cfg.Rates.StoredWindow = time.Hour
	}
	if cfg.PlanTTL <= 0 {
		cfg.PlanTTL = 5 * time.Minute
	}
	if cfg.LockTTL <= 0 {
		cfg.LockTTL = 15 * time.Second
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.DiscardHandler)
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	s := &Service{
		cfg: cfg, st: st, v: v, log: cfg.Logger, registry: map[string]contract.SignalMeta{},
		parsing: newGate(parsedValues), networks: newNetworks(cfg.Rates),
		rebuilds: map[string]*rebuildLock{}, bound: map[string]map[string]binding{}, reserved: map[string]roomUse{},
		derivedCache: boundedCache[ConnDerived]{max: maxDerivedBytes}, views: viewCache{max: maxViewBytes},
	}
	if _, err := rand.Read(s.tagKey[:]); err != nil {
		return nil, fmt.Errorf("ingest: draw the key of the network tags: %w", err)
	}
	st.LimitObservations(s.admitObservation)
	for _, m := range contract.Signals {
		s.registry[m.ID] = m
		if cfg.planned(m) && slices.ContainsFunc(m.Contexts, isClientContext) {
			s.eligible = append(s.eligible, m)
		}
	}
	return s, nil
}

// planned reports whether plans ask for a signal: one that the registry marks implemented, one
// that it marks as research, at T4 (eligibleAt), and media.ice exactly when the plans carry ICE
// servers for it.
func (c *Config) planned(m contract.SignalMeta) bool {
	if m.ID == signalICE {
		return c.Probes.ICEServers != nil
	}
	return m.Status == "implemented" || m.Status == "research"
}

func isClientContext(ctx string) bool {
	switch ctx {
	case "window", "worker", "sharedworker", "serviceworker", "iframe":
		return true
	}
	return false
}

// Validator returns the contract schema validator.
func (s *Service) Validator() *Validator { return s.v }

func (s *Service) now() time.Time { return s.cfg.Now().UTC() }

// Register adds the collection API to mux.
func (s *Service) Register(mux *http.ServeMux) {
	counted := func(next http.HandlerFunc) http.Handler {
		return s.cors(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { s.counted(w, r, s.respondErr, next) }))
	}
	mux.Handle("POST /session", counted(s.handleSession))
	mux.Handle("POST /plan", s.cors(http.HandlerFunc(s.handlePlan)))
	mux.Handle("POST /collect", counted(s.handleCollect))
	mux.Handle("PUT /blobs/{sha256}", counted(s.handleBlob))
	mux.Handle("GET /conn", counted(s.handleConn))
	s.registerDemo(mux)
	// A preflight does nothing, and counts as nothing: one that is refused fails its request.
	mux.Handle("OPTIONS /", s.cors(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })))
}

// cors answers allowed cross-origin requests with credentials. Every such answer exposes
// Retry-After, which a page on another origin could not read otherwise: the SDK waits for it
// after a 429 or a 503 (docs/specs/server-api.md, "Cross-origin requests").
func (s *Service) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.originAllowed(r) {
			h := w.Header()
			h.Set("Access-Control-Allow-Origin", r.Header.Get("Origin"))
			h.Set("Access-Control-Allow-Credentials", "true")
			h.Add("Vary", "Origin")
			if r.Method == http.MethodOptions {
				h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
				h.Set("Access-Control-Allow-Headers", "Content-Type, Content-Encoding, Nunchi-Sid, Nunchi-Nonce")
				h.Set("Access-Control-Max-Age", "600")
			} else {
				h.Set("Access-Control-Expose-Headers", "Retry-After")
			}
		}
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, withAnswer(w, r))
	})
}

// originAllowed reports whether a request comes from a page of an allowed origin (exact match).
func (s *Service) originAllowed(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	return origin != "" && slices.Contains(s.cfg.AllowedOrigins, origin)
}

func encodeJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	err := enc.Encode(v)
	return buf.Bytes(), err
}

func writeEncoded(w http.ResponseWriter, status int, data []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(data)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	data, err := encodeJSON(v)
	if err != nil {
		http.Error(w, `{"error":"internal"}`, http.StatusInternalServerError)
		return
	}
	writeEncoded(w, status, data)
}

// ownOrigin reports whether a request comes from a page of the API's own origin.
func ownOrigin(r *http.Request) bool {
	u, err := url.Parse(r.Header.Get("Origin"))
	return err == nil && u.Host != "" && strings.EqualFold(u.Host, r.Host)
}

// writeError answers with an RFC 9457 problem document, as every API of the server does
// (docs/specs/server-api.md, "Errors"): type, title, status, detail and the stable code.
func writeError(w http.ResponseWriter, status int, code, detail string) {
	writeProblem(w, status, code, detail)
}

// httpError carries a status code through helpers.
type httpError struct {
	status int
	code   string
	detail string
	// retryAfter is when a 429 may be retried (default: the rate window).
	retryAfter time.Duration
}

func (e *httpError) Error() string { return e.code + ": " + e.detail }

func fail(status int, code, format string, args ...any) error {
	return &httpError{status: status, code: code, detail: fmt.Sprintf(format, args...)}
}

// retryAfter formats a Retry-After value: whole seconds, rounded up.
func retryAfter(d time.Duration) string {
	return strconv.Itoa(int((d + time.Second - 1) / time.Second))
}

func (s *Service) respondErr(w http.ResponseWriter, r *http.Request, err error) {
	var he *httpError
	if errors.As(err, &he) {
		if he.status == http.StatusTooManyRequests {
			after := cmp.Or(he.retryAfter, s.cfg.Rates.Window)
			w.Header().Set("Retry-After", retryAfter(after))
		}
		writeError(w, he.status, he.code, he.detail)
		return
	}
	if r.Context().Err() != nil && (errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)) {
		return // the client went away, and that is all that failed
	}
	s.log.Error("ingest", "path", r.URL.Path, "err", err)
	writeError(w, http.StatusInternalServerError, "internal", "")
}

// readBody reads a request body within the limits: wireMax bytes as sent when it is gzip-encoded
// (Content-Encoding: gzip, or gzip magic bytes as sendBeacon cannot set headers), and inflatedMax
// bytes after decompression or for uncompressed bodies.
func readBody(r *http.Request, wireMax, inflatedMax int64) ([]byte, error) {
	b, err := readWire(r, wireMax, inflatedMax)
	if err != nil {
		return nil, err
	}
	return b.bytes(int64(len(b.wire)))
}

// clientPrefix returns the client's /24 (IPv4) or /48 (IPv6) prefix for per-network limits.
func clientPrefix(r *http.Request) string { return prefixOf(r.RemoteAddr) }

func prefixOf(remote string) string {
	host, _, err := net.SplitHostPort(remote)
	if err != nil {
		host = remote
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return "unknown"
	}
	return ipintel.Basic(addr).Prefix
}

// chargeStored charges n bytes to the storage budget of the request's client prefix
// (Rates.StoredPerPrefix per StoredWindow), or refuses the request with 429 until the window ends.
// A store error lets the request through, like the rate limits.
func (s *Service) chargeStored(ctx context.Context, r *http.Request, n int64) error {
	window := s.cfg.Rates.StoredWindow
	ok, err := s.st.AllowN(ctx, "stored-prefix", clientPrefix(r), n, s.cfg.Rates.StoredPerPrefix, window)
	if err != nil {
		s.log.Warn("storage budget check failed", "err", err)
		return nil
	}
	if ok {
		return nil
	}
	return &httpError{status: http.StatusTooManyRequests, code: "rate-limited",
		detail: "too much data stored from this network; retry later", retryAfter: s.storedWindowLeft()}
}

// storedWindowLeft is how long the current window of the storage budgets still runs.
func (s *Service) storedWindowLeft() time.Duration { return s.windowLeft(s.cfg.Rates.StoredWindow) }

// windowLeft is how long the current one of the store's windows of a length still runs.
func (s *Service) windowLeft(window time.Duration) time.Duration {
	now := s.now()
	return time.Unix(0, (now.UnixNano()/int64(window)+1)*int64(window)).Sub(now)
}

// budgetWait is how long the storage budget of the network that started a session stays spent,
// which pays for the session's reseals (chargeReseal): zero while there is room left.
func (s *Service) budgetWait(ctx context.Context, sid string) time.Duration {
	if s.cfg.Rates.StoredPerPrefix <= 0 {
		return 0
	}
	notes, err := s.st.SessionNotes(ctx, sid)
	if err != nil || notes[notePrefix] == "" {
		return 0
	}
	used, err := s.st.Used(ctx, "stored-prefix", notes[notePrefix], s.cfg.Rates.StoredWindow)
	if err != nil {
		s.log.Warn("storage budget check failed", "err", err)
		return 0
	}
	if used < s.cfg.Rates.StoredPerPrefix {
		return 0
	}
	return s.storedWindowLeft()
}

// allow applies one rate limit; errors fail open so that a store outage does not drop evidence.
func (s *Service) allow(ctx context.Context, name, key string, limit int) bool {
	return s.allowN(ctx, name, key, 1, int64(limit))
}

// allowN is allow for a budget of units, such as bytes. A request that its client cancelled counts
// as well: what it asks for is under way.
func (s *Service) allowN(ctx context.Context, name, key string, n, limit int64) bool {
	ok, err := s.st.AllowN(context.WithoutCancel(ctx), name, key, n, limit, s.cfg.Rates.Window)
	if err != nil {
		s.log.Warn("rate limit check failed", "name", name, "err", err)
		return true
	}
	return ok
}

var idRE = regexp.MustCompile(`^[A-Za-z0-9_-]{8,128}$`)

// Values of Config.AnomaliesScope.
const (
	AnomaliesContributed = "contributed"
	AnomaliesRetained    = "retained"
)

// sessionFromCookie returns the session whose secret token the request's cookie holds, and the
// token. The public session id alone never identifies a session here.
func (s *Service) sessionFromCookie(r *http.Request) (sid, token string, err error) {
	c, err := r.Cookie(s.cfg.CookieName)
	if err != nil {
		return "", "", nil
	}
	sid, ok, err := s.st.TokenSession(r.Context(), c.Value)
	if err != nil || !ok {
		return "", "", err
	}
	return sid, c.Value, nil
}

// bindConn links the request's connection to a session once per pair, and reports whether it
// bound one now: a connection already bound adds no evidence, so it needs no reseal. A session
// takes at most Limits.MaxSessionConns connections, and none once its visit is over.
func (s *Service) bindConn(ctx context.Context, sid string) bool {
	connID, ok := store.ConnIDFrom(ctx)
	if !ok || sid == "" {
		return false
	}
	done := false
	s.ofConn(ctx, sid, func(b *binding) { done = b.bound })
	if done {
		return false
	}
	if over, err := s.visitOver(ctx, sid); err != nil || over {
		return false
	}
	if n, err := s.st.SessionConnCount(ctx, sid); err != nil || n >= s.cfg.Limits.MaxSessionConns {
		if err == nil {
			s.log.Warn("the session has its maximum of connections; this one is not bound", "sid", sid, "conn", connID)
		}
		return false
	}
	if ok, err := s.keepConn(ctx, sid, connID); err != nil || !ok {
		s.log.Debug("the session's network keeps as much as it may; its connection is not bound", "sid", sid, "conn", connID, "err", err)
		return false
	}
	if err := s.st.BindConn(ctx, connID, sid); err != nil {
		if errors.Is(err, store.ErrConnGone) {
			// Its captures went with a visit that was deleted, or with the time that they wait for
			// one, and nothing brings them back: the client has to connect again.
			endConn(ctx)
			s.log.Debug("bind connection", "conn", connID, "err", err)
			return false
		}
		s.log.Warn("bind connection", "conn", connID, "err", err)
		return false
	}
	s.ofConn(ctx, sid, func(b *binding) { b.bound = true })
	return true
}

// binding is what is remembered of a session at an open connection: whether the connection is
// bound to it, and whether it is known to have a connection over TCP.
type binding struct{ bound, tcp bool }

// ofConn has do read, and change, what is remembered of a session at the connection of a request,
// if anything is.
func (s *Service) ofConn(ctx context.Context, sid string, do func(*binding)) {
	connID, _ := store.ConnIDFrom(ctx)
	s.boundMu.Lock()
	defer s.boundMu.Unlock()
	sessions := s.bound[connID]
	if sessions == nil {
		return
	}
	was := sessions[sid]
	b := was
	if do(&b); b == was {
		return
	}
	if _, ok := sessions[sid]; !ok && len(sessions) >= maxTrackedSessions {
		clear(sessions) // binding again is harmless
	}
	sessions[sid] = b
}

// bindLive is bindConn for a request that does not hold the session lock: it takes the lock and
// binds only to a session that still exists, so a deletion that came first is not undone. What
// the connection shows is sealed by the reseal sweep.
func (s *Service) bindLive(ctx context.Context, sid string) {
	unlock := s.lockSession(sid)
	defer unlock()
	if exists, err := s.sessionExists(ctx, sid); err != nil || !exists || !s.bindConn(ctx, sid) {
		return
	}
	if err := s.st.ScheduleReseal(ctx, sid, s.now()); err != nil {
		s.log.Warn("seal a connection", "sid", sid, "err", err)
	}
}

// maxTrackedSessions bounds the sessions that are remembered for one open connection.
const maxTrackedSessions = 256

// TrackConn starts to remember which sessions an open connection is bound to; the front server
// calls it when the connection opens, and ForgetConn when it closed. Nothing is remembered for
// any other connection: a request may outlive its own, and what it remembered would stay for good.
func (s *Service) TrackConn(connID string) {
	s.boundMu.Lock()
	defer s.boundMu.Unlock()
	if s.bound[connID] == nil {
		s.bound[connID] = map[string]binding{}
	}
}

// ForgetConn drops the cached bindings of a closed connection; the front server calls it.
func (s *Service) ForgetConn(connID string) {
	s.boundMu.Lock()
	delete(s.bound, connID)
	s.boundMu.Unlock()
}

// rebuildLock serialises bundle rebuilds of one session within this process.
type rebuildLock struct {
	mu   sync.Mutex
	refs int
}

func (s *Service) lockSession(sid string) func() {
	s.rebuildMu.Lock()
	l := s.rebuilds[sid]
	if l == nil {
		l = &rebuildLock{}
		s.rebuilds[sid] = l
	}
	l.refs++
	s.rebuildMu.Unlock()
	l.mu.Lock()
	return func() {
		l.mu.Unlock()
		s.rebuildMu.Lock()
		if l.refs--; l.refs == 0 {
			delete(s.rebuilds, sid)
		}
		s.rebuildMu.Unlock()
	}
}

func formatTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z07:00") }

// Replay headers (docs/specs/evidence-bundle.md, "Ingest replay mode").
const (
	ReplayHeader     = "X-Nunchi-Replay"
	ReceivedAtHeader = "X-Nunchi-Received-At"
)

// replayRequest reports whether r is a replayed request, a payload or a blob upload.
func (s *Service) replayRequest(r *http.Request) (bool, error) {
	v := r.Header.Get(ReplayHeader)
	if v == "" {
		return false, nil
	}
	if !s.cfg.ReplayMode {
		return false, fail(http.StatusForbidden, "replay-disabled", "this server does not accept replayed payloads")
	}
	if v != "1" {
		return false, fail(http.StatusBadRequest, "bad-replay", "%s must be 1", ReplayHeader)
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if addr, perr := netip.ParseAddr(host); err != nil || perr != nil || !addr.Unmap().IsLoopback() {
		return false, fail(http.StatusForbidden, "replay-disabled", "replayed payloads are accepted from loopback clients only")
	}
	// A web page that rebinds its own name to 127.0.0.1 is a loopback client too: it sends its own
	// name in Host and Origin.
	if !loopbackHost(r.Host) {
		return false, fail(http.StatusForbidden, "replay-disabled", "replayed payloads need a loopback Host")
	}
	if o := r.Header.Get("Origin"); o != "" {
		if u, err := url.Parse(o); err != nil || !loopbackHost(u.Host) {
			return false, fail(http.StatusForbidden, "replay-disabled", "replayed payloads come from no web page of another origin")
		}
	}
	return true, nil
}

// replayedReceivedAt is when the segment of a replayed payload was received. Only payloads carry
// it: a replayed upload needs no time (evidence-bundle.md, "Ingest replay mode").
func replayedReceivedAt(r *http.Request) (time.Time, error) {
	at, err := time.Parse(time.RFC3339Nano, r.Header.Get(ReceivedAtHeader))
	if err != nil {
		return time.Time{}, fail(http.StatusBadRequest, "bad-replay", "%s must be an RFC 3339 time: %v", ReceivedAtHeader, err)
	}
	return at.UTC(), nil
}

// startReplayed starts the session of a replayed payload at its segment's time, when it is new,
// and notes when the replay began.
func (s *Service) startReplayed(ctx context.Context, sid string, receivedAt time.Time) error {
	_, created, err := s.st.StartSessionAt(ctx, sid, receivedAt)
	if err != nil || !created {
		return err
	}
	return s.st.SetSessionNotes(ctx, sid, map[string]string{noteReplayed: s.now().Format(time.RFC3339Nano)})
}

// maxDerivedBytes bounds the captures whose decoded form the server keeps.
const maxDerivedBytes = 16 * mib

// boundedCache is a concurrent map that forgets its oldest entries when their sizes pass max.
type boundedCache[V any] struct {
	mu        sync.Mutex
	max, used int64
	m         map[string]V
	order     []cacheKey
}

type cacheKey struct {
	key  string
	size int64
}

func (c *boundedCache[V]) get(key string) (V, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, ok := c.m[key]
	return v, ok
}

func (c *boundedCache[V]) put(key string, v V, size int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[string]V{}
	}
	if _, ok := c.m[key]; ok || size > c.max {
		return
	}
	for c.used+size > c.max {
		delete(c.m, c.order[0].key)
		c.used -= c.order[0].size
		c.order = c.order[1:]
	}
	c.m[key] = v
	c.used += size
	c.order = append(c.order, cacheKey{key, size})
}
