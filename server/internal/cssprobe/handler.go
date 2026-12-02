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
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// DefaultPrefix is the URL path prefix of the probe endpoints.
const DefaultPrefix = "/cp/"

// Record types in network/css-probes.jsonl (the "type" member of an observation's data).
const (
	TypeStylesheet = "stylesheet"
	TypeHit        = "hit"
)

// recordedHeaders are the request headers kept with every load. Mail clients and image proxies
// identify themselves here (User-Agent, Via), and Accept and Sec-Fetch-Dest differ by browser
// and by mechanism (image, font, style).
var recordedHeaders = []string{
	"Accept", "Accept-Encoding", "Accept-Language", "Purpose", "Sec-Fetch-Dest", "Sec-Fetch-Mode",
	"Sec-Fetch-Site", "Sec-Purpose", "User-Agent", "Via",
}

// Record is one request to the probe endpoints: the data of a "css-probes" observation. The
// observation carries the time and the request's connection id.
type Record struct {
	Type     string `json:"type"`
	Instance string `json:"instance"`
	Catalog  string `json:"catalog"`
	Version  int    `json:"version"`
	// Bit is set for hits.
	Bit *int `json:"bit,omitempty"`
	// Path is the request path exactly as received.
	Path   string `json:"path"`
	Client string `json:"client"`
	Proto  string `json:"proto"`
	// Headers holds the recordedHeaders that were present, by lowercase name.
	Headers map[string]string `json:"headers"`
}

// Config configures the probe endpoints.
type Config struct {
	// Instance labels every record.
	Instance string
	// Prefix is the URL path prefix, DefaultPrefix when empty. It must start and end with "/".
	Prefix string
	// Catalogs are the catalogs served, by version. Several versions can be served side by side
	// while pages with an older version are still open.
	Catalogs []*Catalog
	// Logger receives operational errors; slog.Default() when nil.
	Logger *slog.Logger
	// Now returns the current time; time.Now when nil. For tests.
	Now func() time.Time
}

// Handler serves <prefix><nonce>/<version>/s.css and <prefix><nonce>/<version>/h/<bit>, where
// <nonce> is the page nonce.
type Handler struct {
	cfg      Config
	rec      store.Recorder
	versions map[int]*Catalog
	log      *slog.Logger
	known    nonceCache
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
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	h := &Handler{cfg: cfg, rec: rec, versions: map[int]*Catalog{}, log: cfg.Logger}
	if h.log == nil {
		h.log = slog.Default()
	}
	for _, c := range cfg.Catalogs {
		if _, dup := h.versions[c.Version]; dup {
			return nil, fmt.Errorf("cssprobe: catalog version %d listed twice", c.Version)
		}
		h.versions[c.Version] = c
	}
	return h, nil
}

// Name identifies the module.
func (h *Handler) Name() string { return "cssprobe" }

// RegisterRoutes mounts the probe endpoints under Config.Prefix.
func (h *Handler) RegisterRoutes(mux *http.ServeMux) { mux.Handle(h.cfg.Prefix, h) }

// StylesheetURL returns the root-relative path of the stylesheet for a page nonce and catalog
// version, for pages the server renders itself (see Snippet).
func (h *Handler) StylesheetURL(nonce string, version int) string {
	return h.cfg.Prefix + nonce + "/" + strconv.Itoa(version) + "/s.css"
}

// PlanStylesheetPath returns the stylesheet path as a collection plan carries it
// (probes.cssProbeStylesheetUrl): relative to the URL of the plan request, without a leading
// slash, for example "cp/<nonce>/1/s.css". The plan endpoint must be served next to the probe
// prefix (plan at <base>/plan, probes at <base>/cp/), so that resolving the path against the
// plan request's URL gives StylesheetURL.
func (h *Handler) PlanStylesheetPath(nonce string, version int) string {
	rel := nonce + "/" + strconv.Itoa(version) + "/s.css"
	if dir := strings.Trim(h.cfg.Prefix, "/"); dir != "" {
		rel = dir[strings.LastIndexByte(dir, '/')+1:] + "/" + rel
	}
	return rel
}

// Snippet returns the markup a page includes to run the probes of a catalog version: the
// stylesheet link and the elements its selectors expect.
func (h *Handler) Snippet(nonce string, version int) (string, error) {
	c, ok := h.versions[version]
	if !ok {
		return "", fmt.Errorf("cssprobe: no catalog version %d", version)
	}
	if !probe.ValidNonce(nonce) {
		return "", fmt.Errorf("cssprobe: nonce %q cannot travel in probe URLs", nonce)
	}
	return `<link rel="stylesheet" href="` + html.EscapeString(h.StylesheetURL(nonce, version)) + `">` + c.HTML, nil
}

// ServeHTTP implements http.Handler.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rest, ok := strings.CutPrefix(r.URL.Path, h.cfg.Prefix)
	if !ok || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		http.NotFound(w, r)
		return
	}
	parts := strings.Split(rest, "/")
	if len(parts) < 3 || !h.knownNonce(r.Context(), parts[0]) {
		http.NotFound(w, r)
		return
	}
	nonce := parts[0]
	version, err := strconv.Atoi(parts[1])
	c := h.versions[version]
	if err != nil || c == nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	switch {
	case len(parts) == 3 && parts[2] == "s.css":
		h.record(nonce, r, c, nil)
		w.Header().Set("Content-Type", "text/css; charset=utf-8")
		_, _ = w.Write([]byte(c.Stylesheet))
	case len(parts) == 4 && parts[2] == "h":
		bit, err := strconv.Atoi(parts[3])
		if err != nil || bit < 0 || bit >= len(c.Bits) || strconv.Itoa(bit) != parts[3] {
			http.NotFound(w, r)
			return
		}
		h.record(nonce, r, c, &bit)
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

// knownNonce reports whether nonce is well formed and issued. A page loads dozens of probe URLs
// with one nonce, so answers are cached briefly.
func (h *Handler) knownNonce(ctx context.Context, nonce string) bool {
	if !probe.ValidNonce(nonce) {
		return false
	}
	now := h.cfg.Now()
	if h.known.get(nonce, now) {
		return true
	}
	_, ok, err := h.rec.NonceSession(ctx, nonce)
	if err != nil {
		h.log.Error("cssprobe: resolve nonce", "err", err)
		return false
	}
	if ok {
		h.known.put(nonce, now.Add(time.Minute))
	}
	return ok
}

func (h *Handler) record(nonce string, r *http.Request, c *Catalog, bit *int) {
	rec := Record{
		Type:     TypeStylesheet,
		Instance: h.cfg.Instance,
		Catalog:  c.Name,
		Version:  c.Version,
		Bit:      bit,
		Path:     r.URL.EscapedPath(),
		Client:   r.RemoteAddr,
		Proto:    r.Proto,
		Headers:  map[string]string{},
	}
	if bit != nil {
		rec.Type = TypeHit
	}
	for _, name := range recordedHeaders {
		if v := r.Header.Values(name); len(v) > 0 {
			rec.Headers[strings.ToLower(name)] = strings.Join(v, ", ")
		}
	}
	connID, _ := store.ConnIDFrom(r.Context())
	obs, err := probe.Observe(probe.KindCSSProbes, probe.SignalCSSProbe, h.cfg.Now(), connID, nonce, rec)
	if err == nil {
		err = h.rec.ObserveNonce(r.Context(), nonce, obs)
	}
	if err != nil {
		h.log.Error("cssprobe: record observation", "instance", h.cfg.Instance, "err", err)
	}
}

// nonceCache remembers issued nonces for a short while; it is bounded and drops expired entries
// when it fills up.
type nonceCache struct {
	mu    sync.Mutex
	until map[string]time.Time
}

const nonceCacheSize = 4096

func (n *nonceCache) get(nonce string, now time.Time) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	t, ok := n.until[nonce]
	return ok && now.Before(t)
}

func (n *nonceCache) put(nonce string, until time.Time) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.until == nil {
		n.until = map[string]time.Time{}
	}
	if len(n.until) >= nonceCacheSize {
		for k, t := range n.until {
			if !until.Before(t) || len(n.until) >= nonceCacheSize {
				delete(n.until, k)
			}
		}
	}
	n.until[nonce] = until
}
