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
)

// DefaultPrefix is the URL path prefix of the probe endpoints.
const DefaultPrefix = "/cp/"

// Record kinds in network/css-probes.jsonl.
const (
	KindStylesheet = "stylesheet"
	KindHit        = "hit"
)

// recordedHeaders are the request headers kept with every load. Mail clients and image proxies
// identify themselves here (User-Agent, Via), and Accept and Sec-Fetch-Dest differ by browser
// and by mechanism (image, font, style).
var recordedHeaders = []string{
	"Accept", "Accept-Encoding", "Accept-Language", "Purpose", "Sec-Fetch-Dest", "Sec-Fetch-Mode",
	"Sec-Fetch-Site", "Sec-Purpose", "User-Agent", "Via",
}

// Record is one request to the probe endpoints: one line of network/css-probes.jsonl.
type Record struct {
	Kind     string `json:"kind"`
	At       string `json:"at"`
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
	// Keyring, when set, limits the endpoints to probe tokens it issued.
	Keyring *probe.Keyring
	// Sink receives the records.
	Sink probe.Sink
	// Logger receives operational errors; slog.Default() when nil.
	Logger *slog.Logger
	// Now returns the current time; time.Now when nil. For tests.
	Now func() time.Time
}

// Handler serves <prefix><token>/<version>/s.css and <prefix><token>/<version>/h/<bit>.
type Handler struct {
	cfg      Config
	versions map[int]*Catalog
	log      *slog.Logger
}

// NewHandler validates cfg and returns the handler.
func NewHandler(cfg Config) (*Handler, error) {
	if cfg.Sink == nil {
		return nil, errors.New("cssprobe: Config.Sink is nil")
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
	h := &Handler{cfg: cfg, versions: map[int]*Catalog{}, log: cfg.Logger}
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

// StylesheetURL returns the path of the stylesheet for a session token and catalog version.
func (h *Handler) StylesheetURL(token string, version int) string {
	return h.cfg.Prefix + token + "/" + strconv.Itoa(version) + "/s.css"
}

// Snippet returns the markup a page includes to run the probes of a catalog version for a
// session: the stylesheet link and the elements its selectors expect.
func (h *Handler) Snippet(token string, version int) (string, error) {
	c, ok := h.versions[version]
	if !ok {
		return "", fmt.Errorf("cssprobe: no catalog version %d", version)
	}
	return `<link rel="stylesheet" href="` + html.EscapeString(h.StylesheetURL(token, version)) + `">` + c.HTML, nil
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
	token, ok := probe.NormalizeToken(parts[0])
	if !ok || (h.cfg.Keyring != nil && !h.cfg.Keyring.Valid(token)) {
		http.NotFound(w, r)
		return
	}
	version, err := strconv.Atoi(parts[1])
	c := h.versions[version]
	if err != nil || c == nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	switch {
	case len(parts) == 3 && parts[2] == "s.css":
		h.record(token, r, c, nil)
		w.Header().Set("Content-Type", "text/css; charset=utf-8")
		_, _ = w.Write([]byte(c.Stylesheet))
	case len(parts) == 4 && parts[2] == "h":
		bit, err := strconv.Atoi(parts[3])
		if err != nil || bit < 0 || bit >= len(c.Bits) || strconv.Itoa(bit) != parts[3] {
			http.NotFound(w, r)
			return
		}
		h.record(token, r, c, &bit)
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

func (h *Handler) record(token string, r *http.Request, c *Catalog, bit *int) {
	rec := Record{
		Kind:     KindStylesheet,
		At:       probe.Timestamp(h.cfg.Now()),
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
		rec.Kind = KindHit
	}
	for _, name := range recordedHeaders {
		if v := r.Header.Values(name); len(v) > 0 {
			rec.Headers[strings.ToLower(name)] = strings.Join(v, ", ")
		}
	}
	obs, err := probe.NewObservation(token, probe.SignalCSSProbe, probe.FileCSSProbes, rec)
	if err == nil {
		err = h.cfg.Sink.Observe(context.Background(), obs)
	}
	if err != nil {
		h.log.Error("cssprobe: record observation", "instance", h.cfg.Instance, "err", err)
	}
}
