package telemetry

import (
	"context"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

// TURN counts the connections of the STUN/TURN probe over TCP and TLS (stun.Stream), each with
// nunchi.turn.transport: tcp or tls. Its methods do nothing on a nil TURN.
type TURN struct {
	open, refused metric.Int64Counter
	active        metric.Int64UpDownCounter
	transport     map[string]metric.MeasurementOption
}

func newTURN(m metric.Meter) (*TURN, error) {
	t := &TURN{transport: map[string]metric.MeasurementOption{}}
	for _, tr := range []string{"tcp", "tls"} {
		t.transport[tr] = metric.WithAttributeSet(attribute.NewSet(attribute.String("nunchi.turn.transport", tr)))
	}
	var err error
	if t.active, err = m.Int64UpDownCounter("nunchi.turn.connections.active", metric.WithUnit("{connection}"),
		metric.WithDescription("Connections that the TURN probe has open over TCP and TLS.")); err != nil {
		return nil, err
	}
	if t.open, err = m.Int64Counter("nunchi.turn.connections.opened", metric.WithUnit("{connection}"),
		metric.WithDescription("Connections that the TURN probe admitted over TCP and TLS.")); err != nil {
		return nil, err
	}
	t.refused, err = m.Int64Counter("nunchi.turn.connections.refused", metric.WithUnit("{connection}"),
		metric.WithDescription("Connections that the TURN probe closed at once, as their network, or the probe, had as many open as it may."))
	return t, err
}

// TURN returns the counters of the TURN probe's connections, or nil when t exports no metrics.
func (t *Telemetry) TURN() *TURN {
	if t == nil || !t.settings.Metrics {
		return nil
	}
	return t.turn
}

func (t *TURN) option(transport string) (metric.MeasurementOption, bool) {
	if t == nil {
		return nil, false
	}
	o, ok := t.transport[transport]
	return o, ok
}

// Opened counts a connection that opens.
func (t *TURN) Opened(transport string) {
	if o, ok := t.option(transport); ok {
		t.open.Add(context.Background(), 1, o)
		t.active.Add(context.Background(), 1, o)
	}
}

// Closed counts a connection that is finished.
func (t *TURN) Closed(transport string) {
	if o, ok := t.option(transport); ok {
		t.active.Add(context.Background(), -1, o)
	}
}

// Refused counts a connection that was closed before anything of it was read.
func (t *TURN) Refused(transport string) {
	if o, ok := t.option(transport); ok {
		t.refused.Add(context.Background(), 1, o)
	}
}
