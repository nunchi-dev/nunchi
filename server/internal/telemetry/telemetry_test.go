package telemetry

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	collmetric "go.opentelemetry.io/proto/slim/otlp/collector/metrics/v1"
	colltrace "go.opentelemetry.io/proto/slim/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/slim/otlp/common/v1"
	tracepb "go.opentelemetry.io/proto/slim/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

// otelVars are the variables that Read and the SDK read; each test sets them all.
var otelVars = []string{
	"OTEL_SDK_DISABLED", "OTEL_TRACES_EXPORTER", "OTEL_METRICS_EXPORTER",
	"OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
	"OTEL_EXPORTER_OTLP_PROTOCOL", "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL", "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL",
	"OTEL_SERVICE_NAME", "OTEL_RESOURCE_ATTRIBUTES", "OTEL_TRACES_SAMPLER", "OTEL_TRACES_SAMPLER_ARG",
}

func env(vars map[string]string) func(string) string {
	return func(k string) string { return vars[k] }
}

func TestRead(t *testing.T) {
	for _, c := range []struct {
		name    string
		vars    map[string]string
		want    Settings
		wantErr string
	}{
		{name: "nothing set", want: Settings{}},
		{name: "endpoint", vars: map[string]string{"OTEL_EXPORTER_OTLP_ENDPOINT": "http://collector:4318"},
			want: Settings{Traces: true, Metrics: true}},
		{name: "metrics endpoint only", vars: map[string]string{"OTEL_EXPORTER_OTLP_METRICS_ENDPOINT": "http://c:4318/v1/metrics"},
			want: Settings{Metrics: true}},
		{name: "exporter otlp to the default endpoint", vars: map[string]string{"OTEL_TRACES_EXPORTER": "otlp"},
			want: Settings{Traces: true}},
		{name: "one signal none", vars: map[string]string{"OTEL_EXPORTER_OTLP_ENDPOINT": "http://c:4318", "OTEL_TRACES_EXPORTER": "none"},
			want: Settings{Metrics: true}},
		{name: "SDK disabled", vars: map[string]string{"OTEL_EXPORTER_OTLP_ENDPOINT": "http://c:4318", "OTEL_SDK_DISABLED": "TRUE"},
			want: Settings{}},
		{name: "http/protobuf", vars: map[string]string{"OTEL_EXPORTER_OTLP_ENDPOINT": "http://c:4318", "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf"},
			want: Settings{Traces: true, Metrics: true}},
		{name: "grpc", vars: map[string]string{"OTEL_EXPORTER_OTLP_ENDPOINT": "http://c:4317", "OTEL_EXPORTER_OTLP_PROTOCOL": "grpc"},
			wantErr: "http/protobuf"},
		{name: "grpc for a signal that is off", vars: map[string]string{"OTEL_EXPORTER_OTLP_PROTOCOL": "grpc"},
			want: Settings{}},
		{name: "another exporter", vars: map[string]string{"OTEL_METRICS_EXPORTER": "prometheus"},
			wantErr: "otlp or none"},
	} {
		t.Run(c.name, func(t *testing.T) {
			got, err := Read(env(c.vars))
			if c.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), c.wantErr) {
					t.Fatalf("err = %v, want one about %q", err, c.wantErr)
				}
				return
			}
			if err != nil || got != c.want {
				t.Fatalf("Read = %+v, %v; want %+v", got, err, c.want)
			}
		})
	}
}

type plain struct{}

func (plain) ServeHTTP(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) }

func TestOffDoesNothing(t *testing.T) {
	tel, err := Start(context.Background(), Settings{}, Service{"nunchi-server", "test"}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	if tel.Enabled() {
		t.Fatal("telemetry without settings is enabled")
	}
	var next http.Handler = plain{}
	if h := tel.HTTP("api", next); h != next {
		t.Errorf("HTTP wrapped the handler: %T", h)
	}
	if tel.RedisHook() != nil || tel.Front() != nil {
		t.Error("a Redis hook or front counters without settings")
	}
	tel.Front().Opened(TCP) // a nil Front counts nothing, and does not fail
	if err := tel.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	var none *Telemetry
	if none.Enabled() || none.HTTP("api", next) != next || none.RedisHook() != nil || none.Shutdown(context.Background()) != nil {
		t.Error("a nil Telemetry does something")
	}
}

// collector is an OTLP/HTTP receiver.
type collector struct {
	srv     *httptest.Server
	mu      sync.Mutex
	spans   []*tracepb.Span
	metrics []*collmetric.ExportMetricsServiceRequest
	bodies  [][]byte
}

func newCollector(t *testing.T) *collector {
	c := &collector{}
	c.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		c.bodies = append(c.bodies, body)
		switch r.URL.Path {
		case "/v1/traces":
			var req colltrace.ExportTraceServiceRequest
			if err := proto.Unmarshal(body, &req); err != nil {
				t.Error(err)
			}
			for _, rs := range req.ResourceSpans {
				for _, ss := range rs.ScopeSpans {
					c.spans = append(c.spans, ss.Spans...)
				}
			}
		case "/v1/metrics":
			var req collmetric.ExportMetricsServiceRequest
			if err := proto.Unmarshal(body, &req); err != nil {
				t.Error(err)
			}
			c.metrics = append(c.metrics, &req)
		default:
			t.Errorf("export to %s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/x-protobuf")
	}))
	t.Cleanup(c.srv.Close)
	return c
}

// start starts telemetry that exports to c.
func (c *collector) start(t *testing.T) *Telemetry {
	t.Helper()
	for _, v := range otelVars {
		t.Setenv(v, "")
	}
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", c.srv.URL)
	s, err := Read(os.Getenv)
	if err != nil {
		t.Fatal(err)
	}
	tel, err := Start(context.Background(), s, Service{"nunchi-server", "test"}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	return tel
}

func (c *collector) metricNames() map[string]bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	names := map[string]bool{}
	for _, req := range c.metrics {
		for _, rm := range req.ResourceMetrics {
			for _, sm := range rm.ScopeMetrics {
				for _, m := range sm.Metrics {
					names[m.Name] = true
				}
			}
		}
	}
	return names
}

func attrs(kvs []*commonpb.KeyValue) map[string]string {
	m := map[string]string{}
	for _, kv := range kvs {
		switch v := kv.Value.Value.(type) {
		case *commonpb.AnyValue_StringValue:
			m[kv.Key] = v.StringValue
		case *commonpb.AnyValue_IntValue:
			m[kv.Key] = strconv.FormatInt(v.IntValue, 10)
		}
	}
	return m
}

func TestRequestsAreExportedWithoutTheVisitor(t *testing.T) {
	c := newCollector(t)
	tel := c.start(t)

	mux := http.NewServeMux()
	mux.HandleFunc("PUT /blobs/{sha256}", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusCreated) })
	mux.HandleFunc("GET /boom", func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "no", http.StatusServiceUnavailable) })
	h := tel.HTTP("api", mux)

	secrets := []string{"s_secretsession", "0123456789abcdef", "198.51.100.7", "SecretAgent/1.0", "n_secretnonce"}
	req := httptest.NewRequest("PUT", "/blobs/0123456789abcdef?sid=s_secretsession", strings.NewReader("x"))
	req.RemoteAddr = "198.51.100.7:51234"
	req.Header.Set("User-Agent", "SecretAgent/1.0")
	req.Header.Set("Nunchi-Nonce", "n_secretnonce")
	req.Header.Set("Traceparent", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status %d", rec.Code)
	}
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/boom", nil))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("BREW", "/nowhere", nil))

	if err := tel.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	c.mu.Lock()
	spans := c.spans
	bodies := bytes.Join(c.bodies, nil)
	c.mu.Unlock()
	byName := map[string]*tracepb.Span{}
	for _, s := range spans {
		byName[s.Name] = s
	}
	put := byName["PUT /blobs/{sha256}"]
	if put == nil {
		t.Fatalf("no span of the upload among %d", len(spans))
	}
	a := attrs(put.Attributes)
	want := map[string]string{"http.request.method": "PUT", "http.route": "/blobs/{sha256}",
		"http.response.status_code": "201", "nunchi.listener": "api", "network.protocol.version": "1.1"}
	for k, v := range want {
		if a[k] != v {
			t.Errorf("span attribute %s = %q, want %q", k, a[k], v)
		}
	}
	if put.Kind != tracepb.Span_SPAN_KIND_SERVER || len(put.ParentSpanId) != 0 {
		t.Errorf("span kind %v, parent %x: want a server span that a visitor's traceparent does not continue", put.Kind, put.ParentSpanId)
	}
	if boom := byName["GET /boom"]; boom == nil || boom.Status.GetCode() != tracepb.Status_STATUS_CODE_ERROR || attrs(boom.Attributes)["error.type"] != "503" {
		t.Errorf("the 503 span: %v", boom)
	}
	if other := byName["_OTHER"]; other == nil || attrs(other.Attributes)["http.response.status_code"] != "404" {
		t.Errorf("an unknown method on no route: %v", other)
	}
	for _, s := range secrets {
		if bytes.Contains(bodies, []byte(s)) {
			t.Errorf("the export holds %q", s)
		}
	}
	names := c.metricNames()
	for _, n := range []string{"http.server.request.duration", "http.server.active_requests", "go.goroutine.count", "go.memory.used"} {
		if !names[n] {
			t.Errorf("no metric %s among %v", n, names)
		}
	}
}

func TestRedisCommandsAreMeasuredByName(t *testing.T) {
	c := newCollector(t)
	tel := c.start(t)
	mr := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	defer client.Close()
	client.AddHook(tel.RedisHook())

	ctx := context.Background()
	// A command outside a span is measured, but starts no trace.
	if err := client.Set(ctx, "sess:s_secretsession:key", "secretvalue", 0).Err(); err != nil {
		t.Fatal(err)
	}
	// Within a request's span, each command and pipeline is a child span.
	h := tel.HTTP("api", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := client.Get(r.Context(), "sess:s_secretsession:key").Err(); err != nil {
			t.Error(err)
		}
		if err := client.Get(r.Context(), "sess:s_secretsession:none").Err(); err != redis.Nil {
			t.Errorf("GET of no key: %v", err)
		}
		pipe := client.Pipeline()
		pipe.Incr(r.Context(), "n")
		pipe.Incr(r.Context(), "n")
		if _, err := pipe.Exec(r.Context()); err != nil {
			t.Error(err)
		}
		if err := client.LPush(r.Context(), "sess:s_secretsession:key", "x").Err(); err == nil {
			t.Error("LPUSH onto a string worked")
		}
	}))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil))
	if err := tel.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	var server *tracepb.Span
	children := map[string][]*tracepb.Span{}
	for _, s := range c.spans {
		if s.Kind == tracepb.Span_SPAN_KIND_SERVER {
			server = s
		} else {
			children[s.Name] = append(children[s.Name], s)
		}
	}
	if server == nil {
		t.Fatal("no server span")
	}
	if len(children["SET"]) != 0 {
		t.Error("the SET outside a request has a span")
	}
	// A connection that opens sends HELLO and others, in a pipeline of their own.
	if len(children["GET"]) != 2 || len(children["PIPELINE"]) == 0 || len(children["LPUSH"]) != 1 {
		t.Fatalf("child spans %v", keys(children))
	}
	for _, s := range c.spans {
		if s.Kind == tracepb.Span_SPAN_KIND_CLIENT && !bytes.Equal(s.ParentSpanId, server.SpanId) {
			t.Errorf("%s is no child of the request", s.Name)
		}
	}
	for _, g := range children["GET"] {
		if a := attrs(g.Attributes); a["db.system.name"] != "redis" || a["db.operation.name"] != "GET" || a["error.type"] != "" {
			t.Errorf("GET span attributes %v: a missing key is no error", a)
		}
	}
	batches := 0
	for _, p := range children["PIPELINE"] {
		if attrs(p.Attributes)["db.operation.batch.size"] == "2" {
			batches++
		}
	}
	if batches == 0 {
		t.Error("no pipeline of two commands")
	}
	if a := attrs(children["LPUSH"][0].Attributes); a["error.type"] != "WRONGTYPE" {
		t.Errorf("LPUSH attributes %v", a)
	}
	bodies := bytes.Join(c.bodies, nil)
	for _, s := range []string{"s_secretsession", "secretvalue"} {
		if bytes.Contains(bodies, []byte(s)) {
			t.Errorf("the export holds %q", s)
		}
	}
	found := false
	for _, req := range c.metrics {
		for _, rm := range req.ResourceMetrics {
			for _, sm := range rm.ScopeMetrics {
				for _, m := range sm.Metrics {
					found = found || m.Name == "db.client.operation.duration"
				}
			}
		}
	}
	if !found {
		t.Error("no db.client.operation.duration")
	}
}

func keys[V any](m map[string]V) []string {
	var ks []string
	for k := range m {
		ks = append(ks, k)
	}
	return ks
}
