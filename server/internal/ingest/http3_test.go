package ingest

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/ingest/ipintel"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

// A report without the evidence of a connection over TCP says why, when the visit had none.
func TestReportOfAVisitOverHTTP3Alone(t *testing.T) {
	ctx := context.Background()
	for _, tcp := range []bool{false, true} {
		h := demoHarness(t)
		sess := h.session()
		for _, transport := range []string{"quic", "tcp"} {
			if transport == "tcp" && !tcp {
				continue
			}
			id := store.NewID("c")
			if err := h.st.OpenConn(ctx, store.Conn{ID: id, Transport: transport, Listener: "tls", Local: "198.51.100.1:443", Remote: "192.0.2.10:51001", AcceptedAt: h.now}); err != nil {
				t.Fatal(err)
			}
			if transport == "quic" {
				h.capture(id, store.CaptureQUICInitial, tlstest.ChromeLike(0x0a0a, 0x1a1a, nil).Message(), map[string]any{"complete": true})
			}
			if err := h.st.BindConn(ctx, id, sess.SID); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
			t.Fatal(err)
		}
		network := h.report(sess.SID)["network"].(map[string]any)
		for _, name := range []string{"tls", "http2", "tcp"} {
			v := network[name].(map[string]any)
			detail, _ := v["detail"].(string)
			if v["status"] != "missing" || strings.Contains(detail, "HTTP/3") == tcp {
				t.Errorf("a visit with a connection over TCP %v: %s is %v", tcp, name, v)
			}
		}
	}
}

// The visitor's WebRTC address and that of the requests are compared when they are of one family.
// A visitor who has both reaches the page over IPv6 and an IPv4 probe over IPv4, and nothing is
// wrong with that.
func TestWebRTCAddressOfAnotherFamily(t *testing.T) {
	const v6, other6, v4, other4 = "2001:db8:5::7", "2001:db8:9::1", "198.51.100.23", "203.0.113.9"
	for name, c := range map[string]struct {
		http            string
		srflx, probed   []string
		public, matches any
	}{
		"IPv6, the probe over IPv4":            {http: v6, probed: []string{v4}, public: v4},
		"IPv6, a candidate over IPv4":          {http: v6, srflx: []string{v4}, probed: []string{v4}, public: v4},
		"IPv6, candidates of both":             {http: v6, srflx: []string{v4, v6}, public: v6, matches: true},
		"IPv6, candidates of both, turned":     {http: v6, srflx: []string{v6, v4}, public: v6, matches: true},
		"IPv6, another one among them":         {http: v6, srflx: []string{v4, other6}, public: other6, matches: false},
		"IPv6, two, one of which it is":        {http: v6, srflx: []string{other6, v6}, public: v6, matches: true},
		"IPv6, a candidate, the probe of both": {http: v6, srflx: []string{v4}, probed: []string{v6}, public: v6, matches: true},
		"IPv4":                                 {http: v4, srflx: []string{v4}, public: v4, matches: true},
		"IPv4, behind something":               {http: v4, srflx: []string{other4}, probed: []string{other4}, public: other4, matches: false},
		"IPv4, the probe over IPv6":            {http: v4, probed: []string{v6}, public: v6},
		"IPv4, only the probe":                 {http: v4, probed: []string{v4}, public: v4, matches: true},
		"IPv4, mapped":                         {http: v4, probed: []string{"::ffff:" + v4}, public: v4, matches: true},
		"no address of the requests":           {srflx: []string{v4}, public: v4},
		"none":                                 {http: v6},
	} {
		var candidates, observations []any
		for _, a := range c.srflx {
			candidates = append(candidates, map[string]any{"type": "srflx", "address": a})
		}
		for i, a := range c.probed {
			observations = append(observations, map[string]any{"client": fmt.Sprintf("[%s]:%d", a, 4000+i)})
		}
		candidates = append(candidates, map[string]any{"type": "host", "address": "c0a80105-1234-4abc-8def-0123456789ab.local"})
		ev := &evidenceView{
			records: map[string]object{ipintel.Signal: {"ip": c.http}, signalICE: {"observations": observations}},
			client:  map[string]*clientRecord{signalICE: {OK: true, raw: object{"candidates": candidates}}},
		}
		v := webrtcValue(ev)
		value, _ := v["value"].(object)
		if v["status"] != "ok" || value["publicIp"] != c.public || value["matchesHttpIp"] != c.matches || value["localCandidates"] != "mdns" {
			t.Errorf("%s: %v", name, v)
		}
	}
}

// What a server that does not speak HTTP/3 answers says nothing of it.
func TestNoHTTP3(t *testing.T) {
	h := demoHarness(t)
	for _, r := range []*http.Request{
		httptest.NewRequest(http.MethodPost, "https://api.example/session", nil),
		httptest.NewRequest(http.MethodGet, "https://api.example/v1/report", nil),
	} {
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, r)
		if v := rec.Header().Get("Alt-Svc"); v != "" {
			t.Errorf("%s %s: Alt-Svc %q", r.Method, r.URL.Path, v)
		}
	}
}
