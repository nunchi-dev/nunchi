package telemetry

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
	colltrace "go.opentelemetry.io/proto/slim/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/slim/otlp/common/v1"
	tracepb "go.opentelemetry.io/proto/slim/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

func TestReadTraceConfig(t *testing.T) {
	for _, c := range []struct {
		name    string
		vars    map[string]string
		url     string
		headers map[string]string
		gzip    bool
		timeout time.Duration
		wantErr string
	}{
		{name: "default", url: "http://localhost:4318/v1/traces"},
		{name: "endpoint gets the path of the signal", vars: map[string]string{"OTEL_EXPORTER_OTLP_ENDPOINT": "https://c:4318/otlp/"},
			url: "https://c:4318/otlp/v1/traces"},
		{name: "the signal's endpoint is used as it is", vars: map[string]string{
			"OTEL_EXPORTER_OTLP_ENDPOINT": "http://other:4318", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "http://c:4318/spans"},
			url: "http://c:4318/spans"},
		{name: "the signal's endpoint without a path", vars: map[string]string{"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "http://c:4318"},
			url: "http://c:4318/"},
		{name: "headers, the signal's over the general ones", vars: map[string]string{
			"OTEL_EXPORTER_OTLP_HEADERS":        "api-key=general, x-tenant = a%20b",
			"OTEL_EXPORTER_OTLP_TRACES_HEADERS": "api-key=traces"},
			url: "http://localhost:4318/v1/traces", headers: map[string]string{"api-key": "traces", "x-tenant": "a b"}},
		{name: "gzip and a timeout", vars: map[string]string{"OTEL_EXPORTER_OTLP_COMPRESSION": "GZIP", "OTEL_EXPORTER_OTLP_TRACES_TIMEOUT": "250"},
			url: "http://localhost:4318/v1/traces", gzip: true, timeout: 250 * time.Millisecond},
		{name: "no compression", vars: map[string]string{"OTEL_EXPORTER_OTLP_COMPRESSION": "none"}, url: "http://localhost:4318/v1/traces"},
		{name: "another scheme", vars: map[string]string{"OTEL_EXPORTER_OTLP_ENDPOINT": "grpc://c:4317"}, wantErr: "http or https"},
		{name: "no host", vars: map[string]string{"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "http:///v1/traces"}, wantErr: "http or https"},
		{name: "a header without a value", vars: map[string]string{"OTEL_EXPORTER_OTLP_HEADERS": "api-key"}, wantErr: "key=value"},
		{name: "a header that does not unescape", vars: map[string]string{"OTEL_EXPORTER_OTLP_HEADERS": "k=%zz"}, wantErr: "key=value"},
		{name: "another compression", vars: map[string]string{"OTEL_EXPORTER_OTLP_COMPRESSION": "zstd"}, wantErr: "gzip or none"},
		{name: "a timeout that is no number", vars: map[string]string{"OTEL_EXPORTER_OTLP_TIMEOUT": "10s"}, wantErr: "milliseconds"},
		{name: "a negative timeout", vars: map[string]string{"OTEL_EXPORTER_OTLP_TIMEOUT": "-1"}, wantErr: "milliseconds"},
		{name: "a certificate that is not there", vars: map[string]string{"OTEL_EXPORTER_OTLP_CERTIFICATE": "/nowhere/ca.pem"}, wantErr: "CERTIFICATE"},
		{name: "a client key without its certificate", vars: map[string]string{"OTEL_EXPORTER_OTLP_CLIENT_KEY": "/nowhere/key.pem"}, wantErr: "CLIENT_CERTIFICATE"},
	} {
		t.Run(c.name, func(t *testing.T) {
			got, err := readTraceConfig(env(c.vars))
			if c.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), c.wantErr) {
					t.Fatalf("err = %v, want one about %q", err, c.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			want := c.timeout
			if want == 0 {
				want = 10 * time.Second
			}
			if got.url != c.url || got.gzip != c.gzip || got.timeout != want || len(got.headers) != len(c.headers) {
				t.Fatalf("got %+v", got)
			}
			for k, v := range c.headers {
				if got.headers[k] != v {
					t.Errorf("header %s = %q, want %q", k, got.headers[k], v)
				}
			}
		})
	}
	// A file with no certificate in it is refused too.
	empty := t.TempDir() + "/empty.pem"
	if err := os.WriteFile(empty, []byte("no PEM here"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readTraceConfig(env(map[string]string{"OTEL_EXPORTER_OTLP_TRACES_CERTIFICATE": empty})); err == nil || !strings.Contains(err.Error(), "no certificate") {
		t.Errorf("an empty certificate file: %v", err)
	}
}

// testSpans returns two ended spans, one a child of the other, with attributes of each kind.
func testSpans(t *testing.T) []sdktrace.ReadOnlySpan {
	t.Helper()
	rec := tracetest.NewSpanRecorder()
	tp := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(rec))
	ctx, parent := tp.Tracer("test").Start(context.Background(), "parent", trace.WithSpanKind(trace.SpanKindServer))
	_, child := tp.Tracer("test").Start(ctx, "child", trace.WithSpanKind(trace.SpanKindClient),
		trace.WithAttributes(attribute.String("s", "x\xffy"), attribute.Int64("i", 7), attribute.Bool("b", true),
			attribute.Float64("f", 1.5), attribute.StringSlice("ss", []string{"a", "b"}), attribute.Int64Slice("is", []int64{1, 2}),
			attribute.BoolSlice("bs", []bool{true}), attribute.Float64Slice("fs", []float64{0.5})))
	child.AddEvent("retry", trace.WithAttributes(attribute.Int("n", 2)))
	child.SetStatus(codes.Error, "broken")
	child.End()
	parent.End()
	return rec.Ended()
}

func gunzip(t *testing.T, body []byte) []byte {
	t.Helper()
	r, err := gzip.NewReader(bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	out, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func TestTraceExporterSendsOTLP(t *testing.T) {
	var got colltrace.ExportTraceServiceRequest
	var header http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header = r.Header.Clone()
		body, _ := io.ReadAll(r.Body)
		if r.Header.Get("Content-Encoding") == "gzip" {
			body = gunzip(t, body)
		}
		if err := proto.Unmarshal(body, &got); err != nil {
			t.Error(err)
		}
	}))
	defer srv.Close()
	e := newTraceExporter(traceConfig{url: srv.URL + "/v1/traces", gzip: true, timeout: time.Second,
		headers: map[string]string{"Api-Key": "k"}})
	if err := e.ExportSpans(context.Background(), testSpans(t)); err != nil {
		t.Fatal(err)
	}
	if header.Get("Api-Key") != "k" || header.Get("Content-Type") != "application/x-protobuf" || header.Get("Content-Encoding") != "gzip" {
		t.Errorf("headers %v", header)
	}
	if len(got.ResourceSpans) != 1 || len(got.ResourceSpans[0].ScopeSpans) != 1 {
		t.Fatalf("grouping %v", got.ResourceSpans)
	}
	ss := got.ResourceSpans[0].ScopeSpans[0]
	if ss.Scope.GetName() != "test" || len(ss.Spans) != 2 {
		t.Fatalf("scope %v with %d spans", ss.Scope, len(ss.Spans))
	}
	byName := map[string]*tracepb.Span{}
	for _, s := range ss.Spans {
		byName[s.Name] = s
	}
	parent, child := byName["parent"], byName["child"]
	if parent == nil || child == nil {
		t.Fatalf("spans %v", byName)
	}
	if !bytes.Equal(child.ParentSpanId, parent.SpanId) || !bytes.Equal(child.TraceId, parent.TraceId) || len(parent.ParentSpanId) != 0 {
		t.Error("the child is not under its parent")
	}
	if parent.Kind != tracepb.Span_SPAN_KIND_SERVER || child.Kind != tracepb.Span_SPAN_KIND_CLIENT {
		t.Errorf("kinds %v %v", parent.Kind, child.Kind)
	}
	if child.Status.GetCode() != tracepb.Status_STATUS_CODE_ERROR || child.Status.GetMessage() != "broken" {
		t.Errorf("status %v", child.Status)
	}
	if child.StartTimeUnixNano == 0 || child.EndTimeUnixNano < child.StartTimeUnixNano {
		t.Errorf("times %d %d", child.StartTimeUnixNano, child.EndTimeUnixNano)
	}
	if len(child.Events) != 1 || child.Events[0].Name != "retry" || len(child.Events[0].Attributes) != 1 {
		t.Errorf("events %v", child.Events)
	}
	values := map[string]*commonpb.AnyValue{}
	for _, kv := range child.Attributes {
		values[kv.Key] = kv.Value
	}
	if s := values["s"].GetStringValue(); s != "x\uFFFDy" {
		t.Errorf("a string that is not UTF-8 went out as %q", s)
	}
	if values["i"].GetIntValue() != 7 || !values["b"].GetBoolValue() || values["f"].GetDoubleValue() != 1.5 {
		t.Errorf("scalars %v", values)
	}
	for k, n := range map[string]int{"ss": 2, "is": 2, "bs": 1, "fs": 1} {
		if got := len(values[k].GetArrayValue().GetValues()); got != n {
			t.Errorf("array %s has %d values, want %d", k, got, n)
		}
	}
}

func TestTraceExporterTriesAgain(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if calls.Add(1) == 1 {
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	defer srv.Close()
	e := newTraceExporter(traceConfig{url: srv.URL, timeout: time.Second})
	start := time.Now()
	if err := e.ExportSpans(context.Background(), testSpans(t)); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 2 || time.Since(start) < time.Second {
		t.Errorf("%d requests in %v: want a second one after the second that the collector asked for", calls.Load(), time.Since(start))
	}
}

func TestTraceExporterStops(t *testing.T) {
	for _, c := range []struct {
		name    string
		answer  func(http.ResponseWriter)
		final   bool
		refused bool
	}{
		{name: "a request that the collector refuses", answer: func(w http.ResponseWriter) { w.WriteHeader(http.StatusBadRequest) }, refused: true},
		{name: "spans that it rejects", answer: func(w http.ResponseWriter) {
			b, _ := proto.Marshal(&colltrace.ExportTraceServiceResponse{PartialSuccess: &colltrace.ExportTracePartialSuccess{RejectedSpans: 1, ErrorMessage: "too old"}})
			w.Write(b)
		}, refused: true},
		{name: "a failure that may pass, once the server stops", answer: func(w http.ResponseWriter) { w.WriteHeader(http.StatusServiceUnavailable) }, final: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			var calls atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				calls.Add(1)
				c.answer(w)
			}))
			defer srv.Close()
			e := newTraceExporter(traceConfig{url: srv.URL, timeout: time.Second})
			if c.final {
				e.finish()
			}
			err := e.ExportSpans(context.Background(), testSpans(t))
			if err == nil || calls.Load() != 1 || errors.Is(err, errRefused) != c.refused {
				t.Errorf("%d requests, err %v", calls.Load(), err)
			}
		})
	}
	// While the server runs, a collector that does not answer is tried until the export's context ends.
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	e := newTraceExporter(traceConfig{url: "http://" + closedAddr(t), timeout: time.Second})
	if err := e.ExportSpans(ctx, testSpans(t)); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("err %v, want the end of the context", err)
	}
	// A wait to try again ends when the server stops: a collector that keeps answering 503 with a
	// long Retry-After does not hold the stop up.
	var calls atomic.Int32
	busy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.Header().Set("Retry-After", "60")
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer busy.Close()
	waiting := newTraceExporter(traceConfig{url: busy.URL, timeout: time.Second})
	go func() {
		for calls.Load() == 0 {
			time.Sleep(time.Millisecond)
		}
		waiting.finish()
	}()
	start := time.Now()
	if err := waiting.ExportSpans(context.Background(), testSpans(t)); err == nil || time.Since(start) > 10*time.Second || calls.Load() != 1 {
		t.Errorf("an export waiting to try again: %v after %v, %d requests", err, time.Since(start), calls.Load())
	}
	waiting.finish() // twice is fine
	// After Shutdown, nothing goes out.
	e.Shutdown(context.Background())
	if err := e.ExportSpans(context.Background(), testSpans(t)); err != nil {
		t.Errorf("an export after Shutdown: %v", err)
	}
}

// closedAddr returns an address where nothing listens.
func closedAddr(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	l.Close()
	return addr
}

// blackhole returns an address that takes connections and never answers.
func blackhole(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var conns []net.Conn
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			conns = append(conns, c)
			mu.Unlock()
		}
	}()
	t.Cleanup(func() {
		l.Close()
		mu.Lock()
		defer mu.Unlock()
		for _, c := range conns {
			c.Close()
		}
	})
	return l.Addr().String()
}

// Shutdown with a collector that cannot be reached makes one request of each signal, side by
// side, and ends with the context it is given.
func TestShutdownWithoutACollector(t *testing.T) {
	for _, c := range []struct {
		name    string
		addr    func(*testing.T) string
		ctx     time.Duration
		highest time.Duration
	}{
		{name: "nothing listens", addr: closedAddr, ctx: 10 * time.Second, highest: 2 * time.Second},
		{name: "nothing answers", addr: blackhole, ctx: 500 * time.Millisecond, highest: 2 * time.Second},
	} {
		t.Run(c.name, func(t *testing.T) {
			for _, v := range otelVars {
				t.Setenv(v, "")
			}
			t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://"+c.addr(t))
			s, err := Read(os.Getenv)
			if err != nil {
				t.Fatal(err)
			}
			tel, err := Start(context.Background(), s, Service{"nunchi-server", "test"}, slog.New(slog.DiscardHandler))
			if err != nil {
				t.Fatal(err)
			}
			tel.HTTP("api", plain{}).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil))
			ctx, cancel := context.WithTimeout(context.Background(), c.ctx)
			defer cancel()
			start := time.Now()
			err = tel.Shutdown(ctx)
			if took := time.Since(start); took > c.highest {
				t.Errorf("Shutdown took %v", took)
			}
			if err == nil {
				t.Error("Shutdown says all went out")
			}
		})
	}
}

// sums returns, for each set of attributes, the last value of the integer sum named name.
func (c *collector) sums(name string) map[string]int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := map[string]int64{}
	for _, req := range c.metrics {
		for _, rm := range req.ResourceMetrics {
			for _, sm := range rm.ScopeMetrics {
				for _, m := range sm.Metrics {
					if m.Name != name {
						continue
					}
					for _, dp := range m.GetSum().GetDataPoints() {
						out[attrKey(dp.Attributes)] = dp.GetAsInt()
					}
				}
			}
		}
	}
	return out
}

// histogramCounts returns, for each set of attributes, the last count of the histogram named name.
func (c *collector) histogramCounts(name string) map[string]uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := map[string]uint64{}
	for _, req := range c.metrics {
		for _, rm := range req.ResourceMetrics {
			for _, sm := range rm.ScopeMetrics {
				for _, m := range sm.Metrics {
					if m.Name != name {
						continue
					}
					for _, dp := range m.GetHistogram().GetDataPoints() {
						out[attrKey(dp.Attributes)] = dp.Count
					}
				}
			}
		}
	}
	return out
}

// attrKey writes the string and integer attributes as sorted k=v pairs.
func attrKey(kvs []*commonpb.KeyValue) string {
	var parts []string
	for k, v := range attrs(kvs) {
		parts = append(parts, k+"="+v)
	}
	slices.Sort(parts)
	return strings.Join(parts, ",")
}

func TestFrontCountsByTransport(t *testing.T) {
	c := newCollector(t)
	tel := c.start(t)
	f := tel.Front()
	f.Opened(TCP)
	f.Opened(TCP)
	f.Closed(TCP)
	f.Opened(UDP)
	f.Refused(UDP)
	f.Refused(UDP)
	f.CaptureRefused(TCP)
	if err := tel.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	tcp, udp := "network.transport=tcp", "network.transport=udp"
	for name, want := range map[string]map[string]int64{
		"nunchi.front.connections.opened":  {tcp: 2, udp: 1},
		"nunchi.front.connections.active":  {tcp: 1, udp: 1},
		"nunchi.front.connections.refused": {udp: 2},
		"nunchi.front.captures.refused":    {tcp: 1},
	} {
		got := c.sums(name)
		if len(got) != len(want) {
			t.Errorf("%s = %v, want %v", name, got, want)
			continue
		}
		for k, v := range want {
			if got[k] != v {
				t.Errorf("%s = %v, want %v", name, got, want)
			}
		}
	}
}

func TestTURNCountsByTransport(t *testing.T) {
	c := newCollector(t)
	tel := c.start(t)
	turn := tel.TURN()
	turn.Opened("tcp")
	turn.Opened("tls")
	turn.Opened("tls")
	turn.Closed("tls")
	turn.Refused("tcp")
	turn.Refused("udp") // no such transport: not counted
	if err := tel.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	tcp, tls := "nunchi.turn.transport=tcp", "nunchi.turn.transport=tls"
	for name, want := range map[string]map[string]int64{
		"nunchi.turn.connections.opened":  {tcp: 1, tls: 2},
		"nunchi.turn.connections.active":  {tcp: 1, tls: 1},
		"nunchi.turn.connections.refused": {tcp: 1},
	} {
		if got := c.sums(name); !maps.Equal(got, want) {
			t.Errorf("%s = %v, want %v", name, got, want)
		}
	}
}

// A handler that panics is a 500 in the span and the metrics, leaves no request active, and
// panics on, for net/http to handle.
func TestAPanicIsA500(t *testing.T) {
	c := newCollector(t)
	tel := c.start(t)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /boom", func(http.ResponseWriter, *http.Request) { panic("boom") })
	h := tel.HTTP("api", mux)
	func() {
		defer func() {
			if p := recover(); p != "boom" {
				t.Errorf("recovered %v, want the handler's panic", p)
			}
		}()
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/boom", nil))
		t.Error("the panic did not go on")
	}()
	if err := tel.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	c.mu.Lock()
	var boom *tracepb.Span
	for _, s := range c.spans {
		if s.Name == "GET /boom" {
			boom = s
		}
	}
	c.mu.Unlock()
	if boom == nil || boom.Status.GetCode() != tracepb.Status_STATUS_CODE_ERROR {
		t.Fatalf("span %v", boom)
	}
	if a := attrs(boom.Attributes); a["http.response.status_code"] != "500" || a["error.type"] != "500" {
		t.Errorf("span attributes %v", a)
	}
	for k, v := range c.sums("http.server.active_requests") {
		if v != 0 {
			t.Errorf("active requests %s = %d", k, v)
		}
	}
	found := false
	for k, n := range c.histogramCounts("http.server.request.duration") {
		found = found || (strings.Contains(k, "http.response.status_code=500") && n == 1)
	}
	if !found {
		t.Errorf("no duration of a 500 among %v", c.histogramCounts("http.server.request.duration"))
	}
}

// A handler that answers by io.Copy, as http.ServeContent does, is a 200.
func TestACopiedBodyIsA200(t *testing.T) {
	c := newCollector(t)
	tel := c.start(t)
	h := tel.HTTP("api", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if _, ok := w.(io.ReaderFrom); !ok {
			t.Error("the response writer lost its ReadFrom")
		}
		io.Copy(w, strings.NewReader("body"))
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/file", nil))
	if rec.Body.String() != "body" {
		t.Errorf("body %q", rec.Body.String())
	}
	if err := tel.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.spans) != 1 || attrs(c.spans[0].Attributes)["http.response.status_code"] != "200" {
		t.Errorf("spans %v", c.spans)
	}
}

// EVALSHA of a script that Redis does not hold yet answers NOSCRIPT, which the client loads the
// script for: no error.
func TestNoScriptIsNoError(t *testing.T) {
	c := newCollector(t)
	tel := c.start(t)
	mr := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	defer client.Close()
	client.AddHook(tel.RedisHook())
	script := redis.NewScript("return 1")
	h := tel.HTTP("api", http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		if err := script.Run(r.Context(), client, nil).Err(); err != nil {
			t.Error(err)
		}
	}))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil))
	if err := tel.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	var evalsha *tracepb.Span
	for _, s := range c.spans {
		if s.Name == "EVALSHA" {
			evalsha = s
		}
	}
	if evalsha == nil {
		t.Fatalf("no EVALSHA among %d spans", len(c.spans))
	}
	if a := attrs(evalsha.Attributes); a["error.type"] != "" || evalsha.Status.GetCode() == tracepb.Status_STATUS_CODE_ERROR {
		t.Errorf("EVALSHA of a new script: %v, %v", a, evalsha.Status)
	}
}
