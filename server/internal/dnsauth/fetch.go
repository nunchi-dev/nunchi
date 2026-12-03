package dnsauth

import (
	"net"
	"net/http"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// A fetch record keeps at most this much of the values a client chooses, in JSON bytes
// (probe.CutString): the Host header, the request target and the User-Agent header. That keeps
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
	// Host is the Host header as received.
	Host string `json:"host"`
	// Client is the address of the HTTP client.
	Client string `json:"client"`
	Method string `json:"method"`
	// Path is the request target as received, with its query.
	Path      string `json:"path"`
	Proto     string `json:"proto"`
	TLS       bool   `json:"tls"`
	UserAgent string `json:"userAgent,omitempty"`
	// Cut lists the values among host, path and userAgent that were longer than the record keeps,
	// with the size and SHA-256 of each whole value.
	Cut probe.Cuts `json:"cut,omitempty"`
}

// RegisterRoutes mounts the fetch handler at Config.FetchPath for every host; requests whose
// Host is not a probe name of an admitted nonce get 404.
func (s *Server) RegisterRoutes(mux *http.ServeMux) {
	mux.Handle("GET "+s.cfg.FetchPath, s.FetchHandler())
}

// FetchHandler serves the probe resource on [<label>.]<nonce label>-<tag>.<probe label>.<zone> and
// records each request.
func (s *Server) FetchHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		nonce, ok := s.probeNonce(strings.ToLower(strings.TrimSuffix(host, ".")) + ".")
		if !ok || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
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
		rec.Path = rec.Cut.String("path", r.URL.RequestURI(), maxFetchPath)
		rec.UserAgent = rec.Cut.String("userAgent", r.UserAgent(), maxFetchUserAgent)
		s.record(r.Context(), nonce, s.cfg.Now(), connID, rec)
		h := w.Header()
		h.Set("Content-Type", "image/gif")
		h.Set("Cache-Control", "no-store")
		// Lets the SDK read the DNS timing of this cross-origin resource (Resource Timing).
		h.Set("Timing-Allow-Origin", "*")
		_, _ = w.Write(pixel)
	})
}
