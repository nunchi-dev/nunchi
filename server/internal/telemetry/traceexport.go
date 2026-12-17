package telemetry

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/sdk/instrumentation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
	colltrace "go.opentelemetry.io/proto/slim/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/slim/otlp/common/v1"
	resourcepb "go.opentelemetry.io/proto/slim/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/slim/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

// The spans go out by traceExporter, a small OTLP/HTTP exporter over the slim protobuf messages.
// The SDK's own (otlptracehttp) brings gRPC and its gateway with its configuration, which doubled
// the server's binary and took some 6 MB of memory at start, also with telemetry off.

// traceConfig is where and how spans are sent, read from the OTEL_EXPORTER_OTLP_* variables as
// otlptracehttp reads them.
type traceConfig struct {
	url     string
	headers map[string]string
	gzip    bool
	timeout time.Duration
	tls     *tls.Config
}

const tracesPath = "/v1/traces"

// readTraceConfig reads the variables of the traces signal, each over the general one.
func readTraceConfig(getenv func(string) string) (traceConfig, error) {
	get := func(name string) string {
		if v := strings.TrimSpace(getenv("OTEL_EXPORTER_OTLP_TRACES_" + name)); v != "" {
			return v
		}
		return strings.TrimSpace(getenv("OTEL_EXPORTER_OTLP_" + name))
	}
	c := traceConfig{url: "http://localhost:4318" + tracesPath, headers: map[string]string{}, timeout: 10 * time.Second}
	if v := strings.TrimSpace(getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")); v != "" {
		u, err := url.Parse(v)
		if err != nil {
			return c, fmt.Errorf("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: %w", err)
		}
		if u.Path == "" { // the URL as it is, but for a path, which is / then
			u.Path = "/"
		}
		c.url = u.String()
	} else if v := strings.TrimSpace(getenv("OTEL_EXPORTER_OTLP_ENDPOINT")); v != "" {
		u, err := url.Parse(v)
		if err != nil {
			return c, fmt.Errorf("OTEL_EXPORTER_OTLP_ENDPOINT: %w", err)
		}
		u.Path = strings.TrimSuffix(u.Path, "/") + tracesPath
		if u.RawPath != "" {
			u.RawPath = strings.TrimSuffix(u.RawPath, "/") + tracesPath
		}
		c.url = u.String()
	}
	if u, err := url.Parse(c.url); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return c, fmt.Errorf("the traces endpoint %q is not an http or https URL", c.url)
	}
	for _, name := range []string{"OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS"} {
		for entry := range strings.SplitSeq(strings.TrimSpace(getenv(name)), ",") {
			if strings.TrimSpace(entry) == "" {
				continue
			}
			k, v, ok := strings.Cut(entry, "=")
			k = strings.TrimSpace(k)
			value, err := url.PathUnescape(strings.TrimSpace(v))
			if !ok || k == "" || err != nil {
				return c, fmt.Errorf("%s: an entry is not key=value", name)
			}
			c.headers[k] = value
		}
	}
	switch v := strings.ToLower(get("COMPRESSION")); v {
	case "gzip":
		c.gzip = true
	case "", "none":
	default:
		return c, fmt.Errorf("OTEL_EXPORTER_OTLP_COMPRESSION: gzip or none, not %q", v)
	}
	if v := get("TIMEOUT"); v != "" {
		ms, err := strconv.ParseInt(v, 10, 64)
		if err != nil || ms < 0 || ms > int64(time.Hour/time.Millisecond) {
			return c, fmt.Errorf("OTEL_EXPORTER_OTLP_TIMEOUT: milliseconds, not %q", v)
		}
		c.timeout = time.Duration(ms) * time.Millisecond
	}
	if v := get("CERTIFICATE"); v != "" {
		pem, err := os.ReadFile(v)
		if err != nil {
			return c, fmt.Errorf("OTEL_EXPORTER_OTLP_CERTIFICATE: %w", err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			return c, fmt.Errorf("OTEL_EXPORTER_OTLP_CERTIFICATE: no certificate in %s", v)
		}
		c.tls = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	}
	if certFile, keyFile := get("CLIENT_CERTIFICATE"), get("CLIENT_KEY"); certFile != "" || keyFile != "" {
		cert, err := tls.LoadX509KeyPair(certFile, keyFile)
		if err != nil {
			return c, fmt.Errorf("OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE and _KEY: %w", err)
		}
		if c.tls == nil {
			c.tls = &tls.Config{MinVersion: tls.VersionTLS12}
		}
		c.tls.Certificates = []tls.Certificate{cert}
	}
	return c, nil
}

// traceExporter sends spans to a collector. A failed request is tried again, a few times while
// the export's context lasts, unless the collector refused the spans; once the server stops
// (finish), only once, so that a collector that cannot be reached does not take the time that the
// metrics have to go out too. finish also ends a wait between two tries.
type traceExporter struct {
	cfg      traceConfig
	client   *http.Client
	final    atomic.Bool
	finished chan struct{} // closed by finish
	once     sync.Once
	closed   atomic.Bool
	gzPool   sync.Pool
}

func newTraceExporter(cfg traceConfig) *traceExporter {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	if cfg.tls != nil {
		tr.TLSClientConfig = cfg.tls
	}
	return &traceExporter{cfg: cfg, client: &http.Client{Transport: tr}, finished: make(chan struct{})}
}

// finish makes each further export one request, and ends the export that waits to try again.
func (e *traceExporter) finish() {
	e.final.Store(true)
	e.once.Do(func() { close(e.finished) })
}

// retryBackoff is the wait before the next try, after n failed ones.
func retryBackoff(n int) time.Duration { return min(time.Second<<n, 5*time.Second) }

// errRefused is a failure that a new try would not change.
var errRefused = errors.New("the collector refused the spans")

func (e *traceExporter) ExportSpans(ctx context.Context, spans []sdktrace.ReadOnlySpan) error {
	if e.closed.Load() || len(spans) == 0 {
		return nil
	}
	body, err := proto.Marshal(&colltrace.ExportTraceServiceRequest{ResourceSpans: resourceSpans(spans)})
	if err != nil {
		return fmt.Errorf("telemetry spans: %w", err)
	}
	if e.cfg.gzip {
		if body, err = e.compress(body); err != nil {
			return err
		}
	}
	for n := 0; ; n++ {
		wait, err := e.send(ctx, body)
		if err == nil || errors.Is(err, errRefused) || e.final.Load() {
			return err
		}
		if wait <= 0 {
			wait = retryBackoff(n)
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return errors.Join(err, ctx.Err())
		case <-e.finished:
			timer.Stop()
			return err
		case <-timer.C:
		}
	}
}

func (e *traceExporter) compress(body []byte) ([]byte, error) {
	var buf bytes.Buffer
	gz, _ := e.gzPool.Get().(*gzip.Writer)
	if gz == nil {
		gz = gzip.NewWriter(&buf)
	} else {
		gz.Reset(&buf)
	}
	defer e.gzPool.Put(gz)
	if _, err := gz.Write(body); err != nil {
		return nil, err
	}
	if err := gz.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// send makes one request. A failure that may pass returns how long the collector asks to wait,
// if it does.
func (e *traceExporter) send(ctx context.Context, body []byte) (time.Duration, error) {
	ctx, cancel := context.WithTimeout(ctx, e.cfg.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, e.cfg.url, bytes.NewReader(body))
	if err != nil {
		return 0, errors.Join(errRefused, err)
	}
	for k, v := range e.cfg.headers {
		req.Header.Set(k, v)
	}
	req.Header.Set("Content-Type", "application/x-protobuf")
	if e.cfg.gzip {
		req.Header.Set("Content-Encoding", "gzip")
	}
	resp, err := e.client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	answer, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		var r colltrace.ExportTraceServiceResponse
		if proto.Unmarshal(answer, &r) == nil {
			if p := r.GetPartialSuccess(); p.GetRejectedSpans() > 0 {
				return 0, fmt.Errorf("%w: %d of them: %s", errRefused, p.GetRejectedSpans(), p.GetErrorMessage())
			}
		}
		return 0, nil
	case resp.StatusCode == http.StatusTooManyRequests, resp.StatusCode == http.StatusBadGateway,
		resp.StatusCode == http.StatusServiceUnavailable, resp.StatusCode == http.StatusGatewayTimeout:
		var wait time.Duration
		if s, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && s > 0 {
			wait = min(time.Duration(s)*time.Second, time.Minute)
		}
		return wait, fmt.Errorf("the collector answered %s", resp.Status)
	}
	return 0, fmt.Errorf("%w: it answered %s", errRefused, resp.Status)
}

func (e *traceExporter) Shutdown(context.Context) error {
	e.closed.Store(true)
	e.client.CloseIdleConnections()
	return nil
}

// resourceSpans groups spans by resource and instrumentation scope, as OTLP does.
func resourceSpans(spans []sdktrace.ReadOnlySpan) []*tracepb.ResourceSpans {
	type scopeKey struct {
		res   *resource.Resource
		scope instrumentation.Scope
	}
	var out []*tracepb.ResourceSpans
	byRes := map[*resource.Resource]*tracepb.ResourceSpans{}
	byScope := map[scopeKey]*tracepb.ScopeSpans{}
	for _, sd := range spans {
		res, scope := sd.Resource(), sd.InstrumentationScope()
		rs := byRes[res]
		if rs == nil {
			rs = &tracepb.ResourceSpans{Resource: &resourcepb.Resource{Attributes: keyValues(res.Attributes())}, SchemaUrl: res.SchemaURL()}
			byRes[res] = rs
			out = append(out, rs)
		}
		k := scopeKey{res, scope}
		ss := byScope[k]
		if ss == nil {
			ss = &tracepb.ScopeSpans{Scope: &commonpb.InstrumentationScope{Name: scope.Name, Version: scope.Version,
				Attributes: keyValues(scope.Attributes.ToSlice())}, SchemaUrl: scope.SchemaURL}
			byScope[k] = ss
			rs.ScopeSpans = append(rs.ScopeSpans, ss)
		}
		ss.Spans = append(ss.Spans, span(sd))
	}
	return out
}

func span(sd sdktrace.ReadOnlySpan) *tracepb.Span {
	sc := sd.SpanContext()
	tid, sid := sc.TraceID(), sc.SpanID()
	s := &tracepb.Span{
		TraceId: tid[:], SpanId: sid[:], TraceState: sc.TraceState().String(),
		Flags:             spanFlags(sc.TraceFlags(), sd.Parent()),
		Name:              validUTF8(sd.Name()),
		Kind:              tracepb.Span_SpanKind(spanKind(sd.SpanKind())),
		StartTimeUnixNano: unixNano(sd.StartTime()), EndTimeUnixNano: unixNano(sd.EndTime()),
		Attributes:             keyValues(sd.Attributes()),
		DroppedAttributesCount: clamp(sd.DroppedAttributes()),
		DroppedEventsCount:     clamp(sd.DroppedEvents()),
		DroppedLinksCount:      clamp(sd.DroppedLinks()),
		Status:                 status(sd.Status()),
	}
	if p := sd.Parent().SpanID(); p.IsValid() {
		s.ParentSpanId = p[:]
	}
	for _, ev := range sd.Events() {
		s.Events = append(s.Events, &tracepb.Span_Event{TimeUnixNano: unixNano(ev.Time), Name: validUTF8(ev.Name),
			Attributes: keyValues(ev.Attributes), DroppedAttributesCount: clamp(ev.DroppedAttributeCount)})
	}
	for _, l := range sd.Links() {
		ltid, lsid := l.SpanContext.TraceID(), l.SpanContext.SpanID()
		s.Links = append(s.Links, &tracepb.Span_Link{TraceId: ltid[:], SpanId: lsid[:],
			TraceState: l.SpanContext.TraceState().String(), Attributes: keyValues(l.Attributes),
			DroppedAttributesCount: clamp(l.DroppedAttributeCount), Flags: spanFlags(l.SpanContext.TraceFlags(), l.SpanContext)})
	}
	return s
}

// spanFlags are the W3C trace flags, and whether the parent was remote.
func spanFlags(tf trace.TraceFlags, parent trace.SpanContext) uint32 {
	flags := uint32(tf) | uint32(tracepb.SpanFlags_SPAN_FLAGS_CONTEXT_HAS_IS_REMOTE_MASK)
	if parent.IsRemote() {
		flags |= uint32(tracepb.SpanFlags_SPAN_FLAGS_CONTEXT_IS_REMOTE_MASK)
	}
	return flags
}

func spanKind(k trace.SpanKind) int32 {
	switch k {
	case trace.SpanKindInternal, trace.SpanKindServer, trace.SpanKindClient, trace.SpanKindProducer, trace.SpanKindConsumer:
		return int32(k) // the same numbers in OTLP
	}
	return 0
}

func status(s sdktrace.Status) *tracepb.Status {
	switch s.Code {
	case codes.Error:
		return &tracepb.Status{Code: tracepb.Status_STATUS_CODE_ERROR, Message: validUTF8(s.Description)}
	case codes.Ok:
		return &tracepb.Status{Code: tracepb.Status_STATUS_CODE_OK}
	}
	return &tracepb.Status{}
}

func unixNano(t time.Time) uint64 {
	if t.IsZero() || t.UnixNano() < 0 {
		return 0
	}
	return uint64(t.UnixNano())
}

func clamp(n int) uint32 { return uint32(min(max(n, 0), int(^uint32(0)))) }

// validUTF8 makes s fit a protobuf string, which must be UTF-8.
func validUTF8(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	return strings.ToValidUTF8(s, "\uFFFD")
}

func keyValues(attrs []attribute.KeyValue) []*commonpb.KeyValue {
	if len(attrs) == 0 {
		return nil
	}
	out := make([]*commonpb.KeyValue, 0, len(attrs))
	for _, kv := range attrs {
		out = append(out, &commonpb.KeyValue{Key: validUTF8(string(kv.Key)), Value: anyValue(kv.Value)})
	}
	return out
}

func anyValue(v attribute.Value) *commonpb.AnyValue {
	array := func(n int, at func(int) *commonpb.AnyValue) *commonpb.AnyValue {
		vals := make([]*commonpb.AnyValue, n)
		for i := range vals {
			vals[i] = at(i)
		}
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_ArrayValue{ArrayValue: &commonpb.ArrayValue{Values: vals}}}
	}
	str := func(s string) *commonpb.AnyValue {
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: validUTF8(s)}}
	}
	switch v.Type() {
	case attribute.BOOL:
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_BoolValue{BoolValue: v.AsBool()}}
	case attribute.INT64:
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: v.AsInt64()}}
	case attribute.FLOAT64:
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_DoubleValue{DoubleValue: v.AsFloat64()}}
	case attribute.STRING:
		return str(v.AsString())
	case attribute.BYTESLICE:
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_BytesValue{BytesValue: v.AsByteSlice()}}
	case attribute.BOOLSLICE:
		s := v.AsBoolSlice()
		return array(len(s), func(i int) *commonpb.AnyValue { return anyValue(attribute.BoolValue(s[i])) })
	case attribute.INT64SLICE:
		s := v.AsInt64Slice()
		return array(len(s), func(i int) *commonpb.AnyValue { return anyValue(attribute.Int64Value(s[i])) })
	case attribute.FLOAT64SLICE:
		s := v.AsFloat64Slice()
		return array(len(s), func(i int) *commonpb.AnyValue { return anyValue(attribute.Float64Value(s[i])) })
	case attribute.STRINGSLICE:
		s := v.AsStringSlice()
		return array(len(s), func(i int) *commonpb.AnyValue { return str(s[i]) })
	case attribute.SLICE:
		s := v.AsSlice()
		return array(len(s), func(i int) *commonpb.AnyValue { return anyValue(s[i]) })
	case attribute.MAP:
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_KvlistValue{KvlistValue: &commonpb.KeyValueList{Values: keyValues(v.AsMap())}}}
	case attribute.EMPTY:
		return &commonpb.AnyValue{}
	}
	return str("INVALID")
}
