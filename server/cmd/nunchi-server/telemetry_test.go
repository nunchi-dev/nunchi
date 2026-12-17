package main

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/alicebob/miniredis/v2"
	collmetric "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	colltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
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
