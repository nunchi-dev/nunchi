package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/nunchi-dev/nunchi/server/cmd/nunchi-server/front"
	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/quiccap"
	"github.com/quic-go/quic-go/http3"
	collmetric "go.opentelemetry.io/proto/slim/otlp/collector/metrics/v1"
	colltrace "go.opentelemetry.io/proto/slim/otlp/collector/trace/v1"
	tracepb "go.opentelemetry.io/proto/slim/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

// otlpVars are the OTEL_* variables that the server reads; a test that sets some clears the rest.
var otlpVars = []string{
	"OTEL_SDK_DISABLED", "OTEL_TRACES_EXPORTER", "OTEL_METRICS_EXPORTER", "OTEL_EXPORTER_OTLP_ENDPOINT",
	"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", "OTEL_EXPORTER_OTLP_PROTOCOL",
	"OTEL_EXPORTER_OTLP_TRACES_PROTOCOL", "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL", "OTEL_TRACES_SAMPLER",
}

func clearOTLP(t *testing.T) {
	for _, v := range otlpVars {
		t.Setenv(v, "")
	}
}

// The server exports the spans of its requests, with the Redis commands under them, and its
// metrics, to the collector that OTEL_EXPORTER_OTLP_ENDPOINT names, and what it still holds when
// it stops.
func TestTelemetryIsExported(t *testing.T) {
	var mu sync.Mutex
	var spans []*tracepb.Span
	metrics := map[string]bool{}
	var bodies [][]byte
	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		defer mu.Unlock()
		bodies = append(bodies, body)
		switch r.URL.Path {
		case "/v1/traces":
			var req colltrace.ExportTraceServiceRequest
			if err := proto.Unmarshal(body, &req); err != nil {
				t.Error(err)
			}
			for _, rs := range req.ResourceSpans {
				for _, ss := range rs.ScopeSpans {
					spans = append(spans, ss.Spans...)
				}
			}
		case "/v1/metrics":
			var req collmetric.ExportMetricsServiceRequest
			if err := proto.Unmarshal(body, &req); err != nil {
				t.Error(err)
			}
			for _, rm := range req.ResourceMetrics {
				for _, sm := range rm.ScopeMetrics {
					for _, m := range sm.Metrics {
						metrics[m.Name] = true
					}
				}
			}
		}
	}))
	defer collector.Close()
	clearOTLP(t)
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", collector.URL)

	mr := miniredis.RunT(t)
	s := startServer(t, nil, "-redis", "redis://"+mr.Addr()+"/0", "-admin-listen", freeAddr(t))
	b := s.browser()
	sess := b.session(b.tcp)
	if a := b.call(b.tcp, http.MethodGet, "/healthz", nil); a.status != http.StatusOK {
		t.Fatalf("healthz %d", a.status)
	}
	resp, err := http.Get("http://" + s.listeners.admin.Addr().String() + "/v1/stats")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if err := s.stop(); err != nil {
		t.Fatal(err)
	}

	mu.Lock()
	defer mu.Unlock()
	names := map[string]*tracepb.Span{}
	for _, sp := range spans {
		names[sp.Name] = sp
	}
	session := names["POST /session"]
	if session == nil || names["GET /healthz"] == nil || names["GET /v1/stats"] == nil {
		t.Fatalf("spans %v", keysOfSpans(names))
	}
	redisUnder := false
	for _, sp := range spans {
		if sp.Kind == tracepb.Span_SPAN_KIND_CLIENT && bytes.Equal(sp.ParentSpanId, session.SpanId) {
			redisUnder = true
		}
	}
	if !redisUnder {
		t.Error("no Redis command under POST /session")
	}
	for _, m := range []string{"http.server.request.duration", "db.client.operation.duration",
		"nunchi.front.connections.opened", "nunchi.front.connections.active", "go.memory.used"} {
		if !metrics[m] {
			t.Errorf("no metric %s", m)
		}
	}
	all := bytes.Join(bodies, nil)
	for _, secret := range []string{sess.SID, sess.Nonce, pageOrigin, "127.0.0.1"} {
		if secret != "" && bytes.Contains(all, []byte(secret)) {
			t.Errorf("the export holds %q", secret)
		}
	}
}

func keysOfSpans(m map[string]*tracepb.Span) (out []string) {
	for k := range m {
		out = append(out, k)
	}
	return out
}

// A protocol that the server does not speak stops it at start, and so does an exporter of
// another kind.
func TestTelemetrySettingsAreChecked(t *testing.T) {
	for _, c := range []struct{ name, value, want string }{
		{"OTEL_EXPORTER_OTLP_PROTOCOL", "grpc", "http/protobuf"},
		{"OTEL_TRACES_EXPORTER", "zipkin", "otlp or none"},
	} {
		clearOTLP(t)
		t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
		t.Setenv(c.name, c.value)
		f, err := parseServe([]string{"-listen", "127.0.0.1:0", "-data", t.TempDir(), "-syn-capture", "off"})
		if err != nil {
			t.Fatal(err)
		}
		err = run(t.Context(), f, slog.New(slog.DiscardHandler), nil)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s=%s: run = %v, want an error about %q", c.name, c.value, err, c.want)
		}
	}
}

// The front server's connections are counted by transport: each refusal of a connection or of
// its capture, and each one that opens and closes, with what the server does with them unchanged.
func TestConnectionsAreCounted(t *testing.T) {
	var mu sync.Mutex
	sums := map[string]int64{}
	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/metrics" {
			return
		}
		body, _ := io.ReadAll(r.Body)
		var req collmetric.ExportMetricsServiceRequest
		if err := proto.Unmarshal(body, &req); err != nil {
			t.Error(err)
		}
		mu.Lock()
		defer mu.Unlock()
		for _, rm := range req.ResourceMetrics {
			for _, sm := range rm.ScopeMetrics {
				for _, m := range sm.Metrics {
					for _, dp := range m.GetSum().GetDataPoints() {
						for _, kv := range dp.Attributes {
							if kv.Key == "network.transport" {
								sums[m.Name+" "+kv.Value.GetStringValue()] = dp.GetAsInt()
							}
						}
					}
				}
			}
		}
	}))
	defer collector.Close()
	clearOTLP(t)
	t.Setenv("OTEL_TRACES_EXPORTER", "none")
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", collector.URL)
	tel, err := startTelemetry(t.Context(), slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}

	var calls []string
	note := func(s string) { calls = append(calls, s) }
	admit := func(remote string) (func(), bool) {
		note("admit " + remote)
		return func() { note("done " + remote) }, remote == "ok"
	}
	capture := func(_ context.Context, id, _ string, _ int) bool {
		note("capture " + id)
		return id == "kept"
	}
	tcp := front.Config{Admit: admit, AdmitCapture: capture,
		OnOpen: func(id string) { note("open " + id) }, OnClose: func(id string) { note("close " + id) }}
	countConnections(&tcp, tel.Front())
	udp := quiccap.Config{Admit: admit, AdmitCapture: capture,
		OnAccept: func(id string) { note("open " + id) }, OnClose: func(id string) { note("close " + id) }}
	countQUIC(&udp, tel.Front())

	ctx := context.Background()
	for _, remote := range []string{"ok", "no", "no"} {
		if done, ok := tcp.Admit(remote); ok != (remote == "ok") || done == nil {
			t.Errorf("TCP admit of %s: %v", remote, ok)
		}
	}
	tcp.OnOpen("a")
	tcp.OnOpen("b")
	tcp.OnClose("a")
	if tcp.AdmitCapture(ctx, "dropped", "", 1) || !tcp.AdmitCapture(ctx, "kept", "", 1) {
		t.Error("TCP capture answers changed")
	}
	if _, ok := udp.Admit("no"); ok {
		t.Error("UDP admit changed")
	}
	udp.OnAccept("q")
	udp.OnClose("q")
	udp.AdmitCapture(ctx, "dropped", "", 1)
	udp.AdmitCapture(ctx, "dropped", "", 1)
	// Through the HTTP/3 server itself: connections that it does not record (the probe host's,
	// or any while the store is full or down) open and close in the counts all the same.
	h3 := quiccap.Config{Unrecorded: func(string) bool { return true }}
	countQUIC(&h3, tel.Front())
	serveQUIC(t, h3, 2)
	if err := tel.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}

	want := []string{"admit ok", "admit no", "admit no", "open a", "open b", "close a", "capture dropped", "capture kept",
		"admit no", "open q", "close q", "capture dropped", "capture dropped"}
	if strings.Join(calls, "; ") != strings.Join(want, "; ") {
		t.Errorf("calls %q, want %q", calls, want)
	}
	mu.Lock()
	defer mu.Unlock()
	for k, v := range map[string]int64{
		"nunchi.front.connections.opened tcp": 2, "nunchi.front.connections.active tcp": 1,
		"nunchi.front.connections.refused tcp": 2, "nunchi.front.captures.refused tcp": 1,
		"nunchi.front.connections.opened udp": 3, "nunchi.front.connections.active udp": 0,
		"nunchi.front.connections.refused udp": 1, "nunchi.front.captures.refused udp": 2,
	} {
		if sums[k] != v {
			t.Errorf("%s = %d, want %d (all: %v)", k, sums[k], v, sums)
		}
	}
	// Without metrics, the configuration is left as it is.
	var plain front.Config
	countConnections(&plain, nil)
	var plainQUIC quiccap.Config
	countQUIC(&plainQUIC, nil)
	if plain.OnOpen != nil || plain.Admit != nil || plainQUIC.OnAccept != nil || plainQUIC.OnClose != nil || plainQUIC.Admit != nil {
		t.Error("no counts changed the configuration")
	}
}

// serveQUIC runs an HTTP/3 server with the configuration on a loopback socket, makes n requests
// to it, each on its own connection, and returns once the server has ended them all.
func serveQUIC(t *testing.T, cfg quiccap.Config, n int) {
	t.Helper()
	cert, err := front.SelfSigned([]string{"localhost"})
	if err != nil {
		t.Fatal(err)
	}
	s, err := quiccap.New(cfg, probe.NewMemoryRecorder(), &tls.Config{Certificates: []tls.Certificate{cert}},
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "ok") }))
	if err != nil {
		t.Fatal(err)
	}
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Serve(ctx, pc) }()
	defer func() { cancel(); <-done }()
	for range n {
		tr := &http3.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, ServerName: "localhost"}}
		resp, err := (&http.Client{Transport: tr, Timeout: 5 * time.Second}).Get("https://" + pc.LocalAddr().String() + "/")
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		tr.Close()
	}
}
