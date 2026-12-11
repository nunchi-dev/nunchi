package dnsauth

import (
	"context"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// DefaultFetchBudget bounds the fetches one page nonce may add. Fetches have a budget of their
// own: anyone who saw the probe name in DNS can send queries for it, but only the page has the
// fetch tag, so the queries cannot use up what the page's fetch needs.
var DefaultFetchBudget = probe.Budget{Records: 8, Bytes: 32 << 10}

// DefaultFetchSessionBudget bounds the fetches all nonces of one session may add together.
var DefaultFetchSessionBudget = probe.Budget{Records: 64, Bytes: 256 << 10}

// fetchTagParam is the query parameter of the probe resource that carries the fetch tag.
const fetchTagParam = "t"

// A fetch record keeps at most this much of the values a client chooses, in JSON bytes
// (probe.CutString): the Host header, the request path and the User-Agent header. That keeps
// the record under 3 KiB, within probe.MaxObservationBytes, whatever a client sends.
const (
	maxFetchHost      = 512
	maxFetchPath      = 512
	maxFetchUserAgent = 1024
)

// pixel is a 1x1 transparent GIF.
var pixel = []byte{
	0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
	0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00,
	0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
}

// Fetch is the HTTP request that followed a resolver probe: the data of a "dns" observation with
// type "fetch". With the queries for the same nonce it links the client address to the resolver
// that resolved the name for it; the observation carries the request's connection id.
type Fetch struct {
	Type     string `json:"type"`
	Instance string `json:"instance"`
	// Seq is the fetch's place among the DNS observations of its nonce, written by the store (see
	// Query.Seq).
	Seq int `json:"seq,omitempty"`
	// Host is the Host header as received.
	Host string `json:"host"`
	// Client is the address of the HTTP client.
	Client string `json:"client"`
	Method string `json:"method"`
	// Path is the request path as received, without its query: the query holds the fetch tag,
	// which the record does not keep.
	Path      string `json:"path"`
	Proto     string `json:"proto"`
	TLS       bool   `json:"tls"`
	UserAgent string `json:"userAgent,omitempty"`
	// Cut lists the values among host, path and userAgent that were longer than the record keeps,
	// with the size and SHA-256 of each whole value.
	Cut probe.Cuts `json:"cut,omitempty"`
}

// FetchTarget returns the request target a page loads from the probe name of nonce:
// Config.FetchPath with the nonce's fetch tag (probe.ChannelFetch) as its query, "<path>?t=<tag>".
// The tag travels inside HTTPS only, so someone who saw the probe name in plaintext DNS cannot make
// the fetch.
func (s *Server) FetchTarget(nonce string) string {
	return s.cfg.FetchPath + "?" + fetchTagParam + "=" + probe.Tag(s.cfg.Key, probe.ChannelFetch, nonce)
}

// ProbeURL returns the URL a page loads for nonce, https://<ProbeHost><FetchTarget>, with
// Config.FetchPort when that is not HTTPS's own: the plan's resolverProbeUrl. ok is false when the nonce has no probe name (see ProbeHost).
func (s *Server) ProbeURL(nonce string) (string, bool) {
	host, ok := s.ProbeHost(nonce)
	if !ok {
		return "", false
	}
	if p := s.cfg.FetchPort; p != 0 && p != 443 {
		host = net.JoinHostPort(host, strconv.Itoa(p))
	}
	return "https://" + host + s.FetchTarget(nonce), true
}

// RegisterRoutes mounts the fetch handler at Config.FetchPath for every host; requests whose
// Host is not a probe name of an admitted nonce, or that lack its fetch tag, get 404.
func (s *Server) RegisterRoutes(mux *http.ServeMux) {
	mux.Handle("GET "+s.cfg.FetchPath, s.FetchHandler())
}

// FetchHandler serves the probe resource on [<label>.]<nonce label>-<tag>.<probe label>.<zone> at
// FetchTarget and records each request within the fetch budgets. A request needs the nonce's fetch
// tag as its only "t" query value; otherwise the probe name alone, which plaintext DNS shows, would
// make a fetch record. Requests without it get 404 before any store lookup.
func (s *Server) FetchHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		nonce, ok := s.nonceOf(strings.ToLower(strings.TrimSuffix(host, ".")) + ".")
		if !ok || (r.Method != http.MethodGet && r.Method != http.MethodHead) || !s.fetchTagged(r, nonce) {
			http.NotFound(w, r)
			return
		}
		if !s.fetchGate.Admit(context.Background(), nonce) {
			http.NotFound(w, r)
			return
		}
		connID, _ := store.ConnIDFrom(r.Context())
		rec := Fetch{
			Type:     "fetch",
			Instance: s.cfg.Instance,
			Client:   r.RemoteAddr,
			Method:   r.Method,
			Proto:    r.Proto,
			TLS:      r.TLS != nil,
		}
		rec.Host = rec.Cut.String("host", r.Host, maxFetchHost)
		rec.Path = rec.Cut.String("path", r.URL.EscapedPath(), maxFetchPath)
		rec.UserAgent = rec.Cut.String("userAgent", r.UserAgent(), maxFetchUserAgent)
		s.record(r.Context(), s.fetchGate, nonce, s.cfg.Now(), connID, rec, fetchSeries)
		h := w.Header()
		h.Set("Content-Type", "image/gif")
		h.Set("Cache-Control", "no-store")
		// Lets the SDK read the DNS timing of this cross-origin resource (Resource Timing).
		h.Set("Timing-Allow-Origin", "*")
		_, _ = w.Write(pixel)
	})
}

// fetchTagged reports whether the query of r holds the fetch tag of nonce as its only "t" value.
func (s *Server) fetchTagged(r *http.Request, nonce string) bool {
	q, err := url.ParseQuery(r.URL.RawQuery)
	tags := q[fetchTagParam]
	return err == nil && len(tags) == 1 && probe.CheckTag(s.cfg.Key, probe.ChannelFetch, nonce, tags[0])
}
