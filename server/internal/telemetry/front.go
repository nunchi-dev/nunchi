package telemetry

import (
	"context"
	"runtime/metrics"

	"go.opentelemetry.io/otel/metric"
)

// Front counts the connections of the capture front server. Its methods do nothing on a nil Front.
type Front struct {
	open, refused, capturesRefused metric.Int64Counter
	active                         metric.Int64UpDownCounter
}

func newFront(m metric.Meter) (*Front, error) {
	f := &Front{}
	var err error
	if f.active, err = m.Int64UpDownCounter("nunchi.front.connections.active", metric.WithUnit("{connection}"),
		metric.WithDescription("Connections that the front server has open.")); err != nil {
		return nil, err
	}
	if f.open, err = m.Int64Counter("nunchi.front.connections.opened", metric.WithUnit("{connection}"),
		metric.WithDescription("Connections that the front server admitted.")); err != nil {
		return nil, err
	}
	if f.refused, err = m.Int64Counter("nunchi.front.connections.refused", metric.WithUnit("{connection}"),
		metric.WithDescription("Connections that the front server closed at once, as their network had as many open, or had opened as many, as it may.")); err != nil {
		return nil, err
	}
	f.capturesRefused, err = m.Int64Counter("nunchi.front.captures.refused", metric.WithUnit("{capture}"),
		metric.WithDescription("Captures of connections that were not stored, as their network had stored all it may."))
	return f, err
}

// Front returns the counters of the front server, or nil when t exports no metrics.
func (t *Telemetry) Front() *Front {
	if t == nil || !t.settings.Metrics {
		return nil
	}
	return t.front
}

// Opened counts a connection that opens.
func (f *Front) Opened() {
	if f != nil {
		f.open.Add(context.Background(), 1)
		f.active.Add(context.Background(), 1)
	}
}

// Closed counts a connection that is finished.
func (f *Front) Closed() {
	if f != nil {
		f.active.Add(context.Background(), -1)
	}
}

// Refused counts a connection that was closed before anything of it was read.
func (f *Front) Refused() {
	if f != nil {
		f.refused.Add(context.Background(), 1)
	}
}

// CaptureRefused counts a capture that was not stored.
func (f *Front) CaptureRefused() {
	if f != nil {
		f.capturesRefused.Add(context.Background(), 1)
	}
}

// observeRuntime reports the goroutines and the memory of the process, as the Go semantic
// conventions name them.
func observeRuntime(m metric.Meter) error {
	goroutines, err := m.Int64ObservableUpDownCounter("go.goroutine.count", metric.WithUnit("{goroutine}"),
		metric.WithDescription("Count of live goroutines."))
	if err != nil {
		return err
	}
	used, err := m.Int64ObservableUpDownCounter("go.memory.used", metric.WithUnit("By"),
		metric.WithDescription("Memory used by the Go runtime."))
	if err != nil {
		return err
	}
	goal, err := m.Int64ObservableUpDownCounter("go.memory.gc.goal", metric.WithUnit("By"),
		metric.WithDescription("Heap size target for the end of the GC cycle."))
	if err != nil {
		return err
	}
	samples := []metrics.Sample{
		{Name: "/sched/goroutines:goroutines"},
		{Name: "/memory/classes/total:bytes"},
		{Name: "/memory/classes/heap/released:bytes"},
		{Name: "/gc/heap/goal:bytes"},
	}
	_, err = m.RegisterCallback(func(_ context.Context, o metric.Observer) error {
		metrics.Read(samples)
		o.ObserveInt64(goroutines, int64(sample(samples[0])))
		o.ObserveInt64(used, int64(sample(samples[1])-sample(samples[2])))
		o.ObserveInt64(goal, int64(sample(samples[3])))
		return nil
	}, goroutines, used, goal)
	return err
}

func sample(s metrics.Sample) uint64 {
	if s.Value.Kind() == metrics.KindUint64 {
		return s.Value.Uint64()
	}
	return 0
}
