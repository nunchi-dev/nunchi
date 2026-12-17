package telemetry

import (
	"context"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/metric"
	semconv "go.opentelemetry.io/otel/semconv/v1.45.0"
	"go.opentelemetry.io/otel/trace"
)

// listenerKey says which listener served a request: "api" for the visitors', "admin" for the admin
// listener.
const listenerKey = attribute.Key("nunchi.listener")

// durationBuckets are the bucket bounds, in seconds, that the HTTP semantic conventions advise.
var durationBuckets = []float64{0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10}

type httpInstruments struct {
	duration metric.Float64Histogram
	active   metric.Int64UpDownCounter
}

func newHTTPInstruments(m metric.Meter) (*httpInstruments, error) {
	duration, err := m.Float64Histogram("http.server.request.duration", metric.WithUnit("s"),
		metric.WithDescription("Duration of HTTP server requests."),
		metric.WithExplicitBucketBoundaries(durationBuckets...))
	if err != nil {
		return nil, err
	}
	active, err := m.Int64UpDownCounter("http.server.active_requests", metric.WithUnit("{request}"),
		metric.WithDescription("Number of active HTTP server requests."))
	return &httpInstruments{duration, active}, err
}

// HTTP returns next with a span and the http.server metrics for every request, as served by the
// listener named listener ("api", "admin"). The span and the metrics name the request by its method,
// the route pattern that a ServeMux inside next matched, the HTTP version and the status: nothing
// of its URL, headers or client. When t exports nothing, HTTP returns next itself.
func (t *Telemetry) HTTP(listener string, next http.Handler) http.Handler {
	if !t.Enabled() {
		return next
	}
	in := t.http
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		method := methodAttr(r.Method)
		base := []attribute.KeyValue{method, listenerKey.String(listener)}
		ctx, span := t.tracer.Start(r.Context(), method.Value.AsString(),
			trace.WithSpanKind(trace.SpanKindServer), trace.WithTimestamp(start),
			trace.WithAttributes(base...))
		in.active.Add(ctx, 1, metric.WithAttributes(base...))
		rec := &statusRecorder{ResponseWriter: w}
		// A ServeMux writes the pattern that it matched into the request that it is given.
		r = r.WithContext(ctx)
		defer func() {
			status := rec.status
			p := recover()
			switch {
			case p != nil:
				status = http.StatusInternalServerError
			case status == 0:
				status = http.StatusOK // what net/http answers for a handler that wrote nothing
			}
			attrs := append(base, semconv.HTTPResponseStatusCode(status),
				semconv.NetworkProtocolVersion(protocolVersion(r)))
			name := method.Value.AsString()
			if route := routeOf(r.Pattern); route != "" {
				attrs = append(attrs, semconv.HTTPRoute(route))
				name += " " + route
			}
			if status >= 500 {
				attrs = append(attrs, semconv.ErrorTypeKey.String(strconv.Itoa(status)))
				span.SetStatus(codes.Error, "")
			}
			span.SetName(name)
			span.SetAttributes(attrs[len(base):]...)
			span.End()
			// A request that a visitor never ends must not keep the context of the metrics alive.
			mctx := context.WithoutCancel(ctx)
			in.duration.Record(mctx, time.Since(start).Seconds(), metric.WithAttributes(attrs...))
			in.active.Add(mctx, -1, metric.WithAttributes(base...))
			if p != nil {
				panic(p)
			}
		}()
		next.ServeHTTP(rec, r)
	})
}

// routeOf returns the path of a ServeMux pattern, such as "/blobs/{sha256}" of
// "PUT /blobs/{sha256}". The server's patterns name no host.
func routeOf(pattern string) string {
	if i := strings.IndexByte(pattern, ' '); i >= 0 {
		pattern = strings.TrimLeft(pattern[i+1:], " \t")
	}
	if strings.HasPrefix(pattern, "/") {
		return pattern
	}
	return "" // a pattern with a host, or none
}

// methodAttr returns the method as the conventions name it: one of the known methods, or "_OTHER",
// so that a client cannot make up values.
func methodAttr(m string) attribute.KeyValue {
	switch m {
	case http.MethodGet:
		return semconv.HTTPRequestMethodGet
	case http.MethodHead:
		return semconv.HTTPRequestMethodHead
	case http.MethodPost:
		return semconv.HTTPRequestMethodPost
	case http.MethodPut:
		return semconv.HTTPRequestMethodPut
	case http.MethodDelete:
		return semconv.HTTPRequestMethodDelete
	case http.MethodOptions:
		return semconv.HTTPRequestMethodOptions
	case http.MethodPatch:
		return semconv.HTTPRequestMethodPatch
	case http.MethodConnect:
		return semconv.HTTPRequestMethodConnect
	case http.MethodTrace:
		return semconv.HTTPRequestMethodTrace
	}
	return semconv.HTTPRequestMethodOther
}

func protocolVersion(r *http.Request) string {
	switch r.ProtoMajor {
	case 1:
		return "1." + strconv.Itoa(r.ProtoMinor)
	case 2, 3:
		return strconv.Itoa(r.ProtoMajor)
	}
	return "other"
}

// statusRecorder notes the status of a response.
type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(code int) {
	if s.status == 0 && code >= 200 {
		s.status = code
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusRecorder) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	return s.ResponseWriter.Write(b)
}

// ReadFrom keeps the sendfile path of a file that is served (io.Copy uses the ReaderFrom of the
// response writer when it has one).
func (s *statusRecorder) ReadFrom(r io.Reader) (int64, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	return io.Copy(s.ResponseWriter, r)
}

// Unwrap is for http.ResponseController.
func (s *statusRecorder) Unwrap() http.ResponseWriter { return s.ResponseWriter }
