// Package telemetry exports metrics and traces of the server's own work with OpenTelemetry, over
// OTLP/HTTP, when the standard OTEL_* environment variables ask for it (Settings). Without them it
// does nothing: no exporter, no goroutine, no connection, and every wrapper returns what it wraps.
//
// What it exports is about the server, never about a visitor: no address, port, User-Agent, URL
// path or query, header, session id, nonce, digest or Redis key or argument goes into an attribute
// or a span name. Requests are named by their route pattern ("POST /collect"), Redis commands by
// their name ("GET"). A visitor's traceparent header is not read, so no trace of a visitor's
// choosing goes on in the server's.
package telemetry

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/metric"
	metricnoop "go.opentelemetry.io/otel/metric/noop"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.45.0"
	"go.opentelemetry.io/otel/trace"
	tracenoop "go.opentelemetry.io/otel/trace/noop"
)

// scope names the instrumentation of this package.
const scope = "github.com/nunchi-dev/nunchi/server/internal/telemetry"

// Settings says which signals are exported. They are read from the environment variables that
// every OpenTelemetry SDK reads (Read):
//
//   - A signal is exported when OTEL_EXPORTER_OTLP_ENDPOINT, or the one of the signal
//     (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT), names a collector,
//     or when OTEL_TRACES_EXPORTER or OTEL_METRICS_EXPORTER is "otlp" (to http://localhost:4318).
//   - OTEL_TRACES_EXPORTER or OTEL_METRICS_EXPORTER "none" turns its signal off, and
//     OTEL_SDK_DISABLED "true" both.
//   - Only OTLP over HTTP with protobuf is spoken: an OTEL_EXPORTER_OTLP_PROTOCOL other than
//     "http/protobuf" stops the server at start, as does an exporter other than "otlp" or "none".
//
// The exporters and the SDK read the rest themselves: OTEL_EXPORTER_OTLP_HEADERS,
// OTEL_EXPORTER_OTLP_CERTIFICATE, OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE and _KEY,
// OTEL_EXPORTER_OTLP_COMPRESSION, OTEL_EXPORTER_OTLP_TIMEOUT (each also of one signal),
// OTEL_SERVICE_NAME, OTEL_RESOURCE_ATTRIBUTES, OTEL_TRACES_SAMPLER and OTEL_TRACES_SAMPLER_ARG,
// OTEL_METRIC_EXPORT_INTERVAL and the like.
type Settings struct{ Traces, Metrics bool }

// Read reads the Settings from getenv, such as os.Getenv.
func Read(getenv func(string) string) (Settings, error) {
	disabled := strings.EqualFold(strings.TrimSpace(getenv("OTEL_SDK_DISABLED")), "true")
	signal := func(name string) (bool, error) {
		// Enumerated values are read without regard to case, as the OpenTelemetry configuration
		// specification asks.
		exporter := strings.ToLower(strings.TrimSpace(getenv("OTEL_" + name + "_EXPORTER")))
		switch exporter {
		case "", "otlp", "none":
		default:
			return false, fmt.Errorf("OTEL_%s_EXPORTER: nunchi-server exports with otlp or none, not %q", name, exporter)
		}
		endpoint := firstSet(getenv, "OTEL_EXPORTER_OTLP_"+name+"_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT")
		on := !disabled && exporter != "none" && (exporter == "otlp" || endpoint != "")
		protocolVar := "OTEL_EXPORTER_OTLP_" + name + "_PROTOCOL"
		protocol := strings.ToLower(firstSet(getenv, protocolVar, "OTEL_EXPORTER_OTLP_PROTOCOL"))
		if on && protocol != "" && protocol != "http/protobuf" {
			return false, fmt.Errorf("%s or OTEL_EXPORTER_OTLP_PROTOCOL: nunchi-server speaks OTLP over http/protobuf, not %q", protocolVar, protocol)
		}
		return on, nil
	}
	traces, err := signal("TRACES")
	if err != nil {
		return Settings{}, err
	}
	metrics, err := signal("METRICS")
	return Settings{Traces: traces, Metrics: metrics}, err
}

func firstSet(getenv func(string) string, names ...string) string {
	for _, n := range names {
		if v := strings.TrimSpace(getenv(n)); v != "" {
			return v
		}
	}
	return ""
}

// Service names what exports: the service.name (unless OTEL_SERVICE_NAME names another) and
// service.version of the resource.
type Service struct{ Name, Version string }

// Telemetry exports the server's metrics and traces. Its zero value, and a nil one, export nothing.
type Telemetry struct {
	settings Settings
	tp       *sdktrace.TracerProvider
	mp       *sdkmetric.MeterProvider
	spans    *traceExporter
	metrics  *metricExporter
	tracer   trace.Tracer
	meter    metric.Meter

	http  *httpInstruments
	redis *redisInstruments
	front *Front
	turn  *TURN
}

// Start starts exporting what s turns on, for svc. Errors of the export afterwards, such as a
// collector that does not answer, are logged, at most once a minute, and stop nothing.
func Start(ctx context.Context, s Settings, svc Service, log *slog.Logger) (*Telemetry, error) {
	t := &Telemetry{settings: s, tracer: tracenoop.NewTracerProvider().Tracer(scope),
		meter: metricnoop.NewMeterProvider().Meter(scope)}
	if !s.Traces && !s.Metrics {
		return t, nil
	}
	res, err := resource.New(ctx,
		resource.WithAttributes(semconv.ServiceName(svc.Name), semconv.ServiceVersion(svc.Version)),
		resource.WithTelemetrySDK(), resource.WithHost(),
		resource.WithFromEnv(), // last, so that OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES win
	)
	if err != nil && res == nil {
		return nil, fmt.Errorf("telemetry resource: %w", err)
	}
	otel.SetErrorHandler(newErrorLog(log))
	if s.Traces {
		cfg, err := readTraceConfig(os.Getenv)
		if err != nil {
			return nil, fmt.Errorf("telemetry trace exporter: %w", err)
		}
		t.spans = newTraceExporter(cfg)
		t.tp = sdktrace.NewTracerProvider(sdktrace.WithBatcher(t.spans), sdktrace.WithResource(res))
		t.tracer = t.tp.Tracer(scope)
	}
	if s.Metrics {
		if t.metrics, err = newMetricExporter(ctx); err != nil {
			return nil, errors.Join(fmt.Errorf("telemetry metric exporter: %w", err), t.Shutdown(ctx))
		}
		t.mp = sdkmetric.NewMeterProvider(sdkmetric.WithReader(sdkmetric.NewPeriodicReader(t.metrics)),
			sdkmetric.WithResource(res))
		t.meter = t.mp.Meter(scope)
	}
	if t.http, err = newHTTPInstruments(t.meter); err == nil {
		if t.redis, err = newRedisInstruments(t.meter); err == nil {
			if t.front, err = newFront(t.meter); err == nil {
				if t.turn, err = newTURN(t.meter); err == nil {
					err = observeRuntime(t.meter)
				}
			}
		}
	}
	if err != nil {
		return nil, errors.Join(err, t.Shutdown(ctx))
	}
	log.Info("telemetry", "traces", s.Traces, "metrics", s.Metrics)
	return t, nil
}

// Enabled reports whether t exports anything.
func (t *Telemetry) Enabled() bool { return t != nil && (t.settings.Traces || t.settings.Metrics) }

// Shutdown exports what t still holds, and stops it. Traces and metrics go out side by side, each
// in one request, so that a collector that cannot be reached takes no longer than one request,
// and one signal none of the other's time.
func (t *Telemetry) Shutdown(ctx context.Context) error {
	if t == nil {
		return nil
	}
	if t.spans != nil {
		t.spans.finish()
	}
	if t.metrics != nil {
		t.metrics.finish()
	}
	var traces, metrics error
	var wg sync.WaitGroup
	if tp := t.tp; tp != nil {
		wg.Go(func() { traces = tp.Shutdown(ctx) })
	}
	if mp := t.mp; mp != nil {
		wg.Go(func() { metrics = mp.Shutdown(ctx) })
	}
	wg.Wait()
	t.tp, t.mp = nil, nil
	return errors.Join(traces, metrics)
}

// errorLog logs the errors of the SDK, at most one a minute, with how many were left out.
type errorLog struct {
	log     *slog.Logger
	mu      sync.Mutex
	last    time.Time
	skipped int
}

func newErrorLog(log *slog.Logger) *errorLog { return &errorLog{log: log} }

func (e *errorLog) Handle(err error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if now := time.Now(); now.Sub(e.last) >= time.Minute {
		e.log.Warn("telemetry export failed", "err", err, "alsoFailedSinceLastLog", e.skipped)
		e.last, e.skipped = now, 0
		return
	}
	e.skipped++
}
