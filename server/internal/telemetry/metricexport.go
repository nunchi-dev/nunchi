package telemetry

import (
	"context"
	"errors"
	"sync/atomic"

	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

// metricExporter exports metrics with otlpmetrichttp, which tries a failed export again while its
// context lasts; once the server stops (finish), with one that sends one request, as the spans go.
type metricExporter struct {
	sdkmetric.Exporter // tries again
	once               sdkmetric.Exporter
	final              atomic.Bool
}

func newMetricExporter(ctx context.Context) (*metricExporter, error) {
	again, err := otlpmetrichttp.New(ctx)
	if err != nil {
		return nil, err
	}
	once, err := otlpmetrichttp.New(ctx, otlpmetrichttp.WithRetry(otlpmetrichttp.RetryConfig{Enabled: false}))
	if err != nil {
		return nil, err
	}
	return &metricExporter{Exporter: again, once: once}, nil
}

func (e *metricExporter) finish() { e.final.Store(true) }

func (e *metricExporter) Export(ctx context.Context, rm *metricdata.ResourceMetrics) error {
	if e.final.Load() {
		return e.once.Export(ctx, rm)
	}
	return e.Exporter.Export(ctx, rm)
}

func (e *metricExporter) Shutdown(ctx context.Context) error {
	return errors.Join(e.Exporter.Shutdown(ctx), e.once.Shutdown(ctx))
}
