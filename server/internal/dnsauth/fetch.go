package dnsauth

import (
	"net"
	"net/http"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// pixel is a 1x1 transparent GIF.
var pixel = []byte{
	0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
	0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00,
	0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
}

// Fetch is the HTTP request that followed a resolver probe: one line of network/dns.jsonl with
// kind "fetch". Together with the queries for the same token it links the client address to the
// resolver that resolved the name for it.
type Fetch struct {
	Kind     string `json:"kind"`
	At       string `json:"at"`
	Instance string `json:"instance"`
	// Host is the Host header exactly as received.
	Host string `json:"host"`
	// Client is the address of the HTTP client.
	Client    string `json:"client"`
	Method    string `json:"method"`
	Path      string `json:"path"`
	Proto     string `json:"proto"`
	TLS       bool   `json:"tls"`
	UserAgent string `json:"userAgent,omitempty"`
}

// FetchHandler serves the probe resource on [<label>.]<token>.<probe label>.<zone> and records
// each request. Mount it for that host pattern on the front server; other hosts get 404.
func (s *Server) FetchHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		token, ok := s.probeToken(strings.ToLower(strings.TrimSuffix(host, ".")) + ".")
		if !ok || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
			http.NotFound(w, r)
			return
		}
		s.record(token, Fetch{
			Kind:      "fetch",
			At:        probe.Timestamp(s.cfg.Now()),
			Instance:  s.cfg.Instance,
			Host:      r.Host,
			Client:    r.RemoteAddr,
			Method:    r.Method,
			Path:      r.URL.RequestURI(),
			Proto:     r.Proto,
			TLS:       r.TLS != nil,
			UserAgent: r.UserAgent(),
		})
		h := w.Header()
		h.Set("Content-Type", "image/gif")
		h.Set("Cache-Control", "no-store")
		// Lets the SDK read the DNS timing of this cross-origin resource (Resource Timing).
		h.Set("Timing-Allow-Origin", "*")
		_, _ = w.Write(pixel)
	})
}
