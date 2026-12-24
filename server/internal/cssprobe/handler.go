package cssprobe

import (
	"context"
	"errors"
	"fmt"
	"html"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// DefaultPrefix is the URL path prefix of the probe endpoints.
const DefaultPrefix = "/cp/"

// DefaultSessionBudget bounds what all nonces of one session may add together.
var DefaultSessionBudget = probe.Budget{Records: 4096, Bytes: 4 << 20}

// Record types in network/css-probes.jsonl (the "type" member of an observation's data).
const (
	TypeStylesheet = "stylesheet"
	TypeHit        = "hit"
	// TypeCutOff records a request for <version>/cutoff: the page took the probes off before their loads
	// were over (the SDK does after its time limit), so a bit that did not load may have been cut
	// off rather than false (DecodeCutOff).
	TypeCutOff = "cutoff"
)

// CutOffPath is the last path segment of the URL a page loads once it has cut the probes' loads off,
// below <prefix><nonce>-<tag>/<version>/ (the TypeScript package's CUT_OFF_PATH).
const CutOffPath = "cutoff"

// recordedHeaders are the request headers kept with every load. Mail clients and image proxies
// identify themselves here (User-Agent, Via), and Accept and Sec-Fetch-Dest differ by browser
// and by mechanism (image, font, style).
var recordedHeaders = []string{
	"Accept", "Accept-Encoding", "Accept-Language", "Purpose", "Sec-Fetch-Dest", "Sec-Fetch-Mode",
	"Sec-Fetch-Site", "Sec-Purpose", "User-Agent", "Via",
}

// A record keeps at most this much of a header value and of the path, in JSON bytes
// (probe.CutString). Browsers stay far below both; the limits keep a record with ten headers
// under 13 KiB, well within probe.MaxObservationBytes, whatever a client sends.
const (
	maxHeaderValue = 1024
	maxPath        = 512
)

// Record is one request to the probe endpoints: the data of a "css-probes" observation. The
// observation carries the time and the request's connection id.
type Record struct {
	Type     string `json:"type"`
	Instance string `json:"instance"`
	Catalog  string `json:"catalog"`
	Version  int    `json:"version"`
	// Bit is set for hits.
	Bit *int `json:"bit,omitempty"`
	// Path is the request path as received.
	Path   string `json:"path"`
	Client string `json:"client"`
	Proto  string `json:"proto"`
	// Headers holds the recordedHeaders that were present, by lowercase name.
	Headers map[string]string `json:"headers"`
	// Cut lists the values above that were longer than the record keeps ("path",
	// "headers.<name>"), with the size and SHA-256 of each whole value.
	Cut probe.Cuts `json:"cut,omitempty"`
	// Source is SourcePayload for a cutoff record that ingest made from a payload (PayloadCutOff),
	// which has no request: its path, client and protocol are empty and it has no headers. A
	// record of a request has none.
	Source string `json:"source,omitempty"`
}

// Config configures the probe endpoints.
type Config struct {
	// Instance labels every record.
	Instance string
	// Prefix is the URL path prefix, DefaultPrefix when empty. It must start and end with "/".
	Prefix string
	// Key signs the channel tags (probe.ChannelKey of the probe secret); required. Probe paths
	// carry <nonce>-<tag>, so a nonce read from the plaintext DNS probe name or a TURN username
	// cannot load CSS probe bits.
	Key []byte
	// Catalogs are the catalogs served, by version. Several versions can be served side by side
	// while pages with an older version are still open.
	Catalogs []*Catalog
	// Budget bounds what one page nonce may add. When zero it allows every bit of the largest
	// catalog to load twice, plus a few stylesheet loads, at 2 KiB a record.
	Budget probe.Budget
	// SessionBudget bounds what all nonces of one session may add together (DefaultSessionBudget
	// when zero; a page loads about a hundred probe URLs).
	SessionBudget probe.Budget
	// MaxNonces and MaxSessions bound the nonces and sessions whose usage the module tracks
	// (probe.GateConfig; its defaults when zero).
	MaxNonces, MaxSessions int
	// Logger receives operational errors; slog.Default() when nil.
	Logger *slog.Logger
	// Now returns the current time; time.Now when nil. For tests.
	Now func() time.Time
}

// Handler serves <prefix><nonce>-<tag>/<version>/s.css, <prefix><nonce>-<tag>/<version>/h/<bit> and
// <prefix><nonce>-<tag>/<version>/cutoff, where <nonce> is the page nonce and <tag> its CSS channel tag. Requests without a valid tag get
// 404 before any store lookup.
type Handler struct {
	cfg      Config
	rec      store.Recorder
	versions map[int]*Catalog
	log      *slog.Logger
	gate     *probe.Gate
}

// New validates cfg and returns the module (Name, RegisterRoutes).
func New(cfg Config, rec store.Recorder) (*Handler, error) {
	if rec == nil {
		return nil, errors.New("cssprobe: nil store.Recorder")
	}
	if len(cfg.Catalogs) == 0 {
		return nil, errors.New("cssprobe: no catalogs")
	}
	if cfg.Prefix == "" {
		cfg.Prefix = DefaultPrefix
	}
	if !strings.HasPrefix(cfg.Prefix, "/") || !strings.HasSuffix(cfg.Prefix, "/") {
		return nil, fmt.Errorf("cssprobe: prefix %q must start and end with /", cfg.Prefix)
	}
	if len(cfg.Key) < probe.MinKeyLen {
		return nil, fmt.Errorf("cssprobe: Config.Key needs at least %d bytes", probe.MinKeyLen)
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	h := &Handler{cfg: cfg, rec: rec, versions: map[int]*Catalog{}, log: cfg.Logger}
	if h.log == nil {
		h.log = slog.Default()
	}
	maxBits := 0
	for _, c := range cfg.Catalogs {
		if _, dup := h.versions[c.Version]; dup {
			return nil, fmt.Errorf("cssprobe: catalog version %d listed twice", c.Version)
		}
		h.versions[c.Version] = c
		maxBits = max(maxBits, len(c.Bits))
	}
	if cfg.Budget == (probe.Budget{}) {
		records := 2*maxBits + 8
		cfg.Budget = probe.Budget{Records: records, Bytes: records << 11}
	}
	if cfg.SessionBudget == (probe.Budget{}) {
		cfg.SessionBudget = DefaultSessionBudget
	}
	gate, err := probe.NewGate(rec, probe.GateConfig{Module: "cssprobe", Budget: cfg.Budget, Session: cfg.SessionBudget, MaxNonces: cfg.MaxNonces, MaxSessions: cfg.MaxSessions, Logger: h.log, Now: cfg.Now})
	if err != nil {
		return nil, fmt.Errorf("cssprobe: %w", err)
	}
	h.cfg.Budget, h.cfg.SessionBudget, h.gate = cfg.Budget, cfg.SessionBudget, gate
	return h, nil
}

// Name identifies the module.
func (h *Handler) Name() string { return "cssprobe" }

// RegisterRoutes mounts the probe endpoints under Config.Prefix.
func (h *Handler) RegisterRoutes(mux *http.ServeMux) { mux.Handle(h.cfg.Prefix, h) }

// StylesheetURL returns the root-relative path of the stylesheet for a page nonce and catalog
// version, for pages the server renders itself (see Snippet).
func (h *Handler) StylesheetURL(nonce string, version int) string {
	return h.cfg.Prefix + h.token(nonce) + "/" + strconv.Itoa(version) + "/s.css"
}

// token is the path segment that carries nonce: <nonce>-<CSS channel tag>.
func (h *Handler) token(nonce string) string {
	return probe.Token(nonce, probe.Tag(h.cfg.Key, probe.ChannelCSS, nonce))
}

// PlanStylesheetPath returns the stylesheet path as a collection plan carries it
// (probes.cssProbeStylesheetUrl): relative to the URL of the plan request, without a leading
// slash, for example "cp/<nonce>-<tag>/1/s.css". The plan endpoint must be served next to the probe
// prefix (plan at <base>/plan, probes at <base>/cp/), so that resolving the path against the
// plan request's URL gives StylesheetURL.
func (h *Handler) PlanStylesheetPath(nonce string, version int) string {
	rel := h.token(nonce) + "/" + strconv.Itoa(version) + "/s.css"
	if dir := strings.Trim(h.cfg.Prefix, "/"); dir != "" {
		rel = dir[strings.LastIndexByte(dir, '/')+1:] + "/" + rel
	}
	return rel
}

// StylesheetToken stands for the stylesheet URL in a catalog's markup. The probe frame of catalog
// v1 (an <iframe srcdoc> whose document links the stylesheet as well, control bit
// control.frame) carries it in place of the URL; EmbedMarkup replaces it.
const StylesheetToken = "{{stylesheet}}"

// EmbedMarkup returns a catalog's markup with StylesheetToken replaced by stylesheetURL, the URL
// the page links the stylesheet with. The URL is escaped twice for HTML because the frame's
// document sits escaped in its srcdoc attribute. A srcdoc document resolves a relative URL
// against the page's base URL, as the page's own link does. The TypeScript package's embedMarkup
// does the same.
func EmbedMarkup(markup, stylesheetURL string) string {
	return strings.ReplaceAll(markup, StylesheetToken, html.EscapeString(html.EscapeString(stylesheetURL)))
}

// Snippet returns the markup a page includes to run the probes of a catalog version: the
// stylesheet link and the elements its selectors expect, with the probe frame linking the same
// stylesheet (EmbedMarkup).
func (h *Handler) Snippet(nonce string, version int) (string, error) {
	c, ok := h.versions[version]
	if !ok {
		return "", fmt.Errorf("cssprobe: no catalog version %d", version)
	}
	if !probe.ValidNonce(nonce) {
		return "", fmt.Errorf("cssprobe: nonce %q cannot travel in probe URLs", nonce)
	}
	u := h.StylesheetURL(nonce, version)
	return `<link rel="stylesheet" href="` + html.EscapeString(u) + `">` + EmbedMarkup(c.HTML, u), nil
}

// ServeHTTP implements http.Handler.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rest, ok := strings.CutPrefix(r.URL.Path, h.cfg.Prefix)
	if !ok || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		http.NotFound(w, r)
		return
	}
	parts := strings.Split(rest, "/")
	if len(parts) < 3 {
		http.NotFound(w, r)
		return
	}
	nonce, tag, ok := probe.SplitToken(parts[0])
	if !ok || !probe.CheckTag(h.cfg.Key, probe.ChannelCSS, nonce, tag) || !h.knownNonce(r.Context(), nonce) {
		http.NotFound(w, r)
		return
	}
	// Only the canonical decimal form names a version: "01" and "+1" would give one probe URL
	// many spellings of any length.
	version, err := strconv.Atoi(parts[1])
	c := h.versions[version]
	if err != nil || c == nil || strconv.Itoa(version) != parts[1] {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	// For every page, and without credentials, which no probe reads: a page with another origin
	// asks for the stylesheet with CORS, as the browser then lists its loads for it.
	w.Header().Set("Access-Control-Allow-Origin", "*")
	switch {
	case len(parts) == 3 && parts[2] == "s.css":
		h.record(nonce, r, c, nil, TypeStylesheet)
		w.Header().Set("Content-Type", "text/css; charset=utf-8")
		_, _ = w.Write([]byte(c.Stylesheet))
	case len(parts) == 4 && parts[2] == "h":
		bit, err := strconv.Atoi(parts[3])
		if err != nil || bit < 0 || bit >= len(c.Bits) || strconv.Itoa(bit) != parts[3] {
			http.NotFound(w, r)
			return
		}
		h.record(nonce, r, c, &bit, TypeHit)
		w.WriteHeader(http.StatusNoContent)
	case len(parts) == 3 && parts[2] == CutOffPath:
		h.record(nonce, r, c, nil, TypeCutOff)
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

// knownNonce reports whether nonce may still add evidence: well formed, issued within the probe
// window and not consumed by a payload. A page loads dozens of probe URLs with one nonce; the
// gate caches its verdicts briefly.
func (h *Handler) knownNonce(ctx context.Context, nonce string) bool {
	return h.gate.Admit(ctx, nonce)
}

// Dropped returns how many loads were not recorded because their nonce's budget was spent.
func (h *Handler) Dropped() uint64 { return h.gate.Dropped() }

func (h *Handler) record(nonce string, r *http.Request, c *Catalog, bit *int, typ string) {
	rec := Record{
		Type:     typ,
		Instance: h.cfg.Instance,
		Catalog:  c.Name,
		Version:  c.Version,
		Bit:      bit,
		Client:   r.RemoteAddr,
		Proto:    r.Proto,
		Headers:  map[string]string{},
	}
	rec.Path = rec.Cut.String("path", r.URL.EscapedPath(), maxPath)
	for _, name := range recordedHeaders {
		if v := r.Header.Values(name); len(v) > 0 {
			name = strings.ToLower(name)
			rec.Headers[name] = rec.Cut.String("headers."+name, strings.Join(v, ", "), maxHeaderValue)
		}
	}
	connID, _ := store.ConnIDFrom(r.Context())
	obs, err := probe.Observe(probe.KindCSSProbes, probe.SignalCSSProbe, h.cfg.Now(), connID, nonce, rec)
	if err != nil {
		h.log.Error("cssprobe: record observation", "instance", h.cfg.Instance, "err", err)
		return
	}
	h.gate.Record(r.Context(), nonce, obs)
}
