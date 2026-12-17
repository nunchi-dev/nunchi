package telemetry

import (
	"context"
	"errors"
	"net"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/metric"
	semconv "go.opentelemetry.io/otel/semconv/v1.45.0"
	"go.opentelemetry.io/otel/trace"
)

// dbBuckets are the bucket bounds, in seconds, that the database semantic conventions advise.
var dbBuckets = []float64{0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10}

type redisInstruments struct{ duration metric.Float64Histogram }

func newRedisInstruments(m metric.Meter) (*redisInstruments, error) {
	d, err := m.Float64Histogram("db.client.operation.duration", metric.WithUnit("s"),
		metric.WithDescription("Duration of database client operations."),
		metric.WithExplicitBucketBoundaries(dbBuckets...))
	return &redisInstruments{d}, err
}

// RedisHook returns a hook for the Redis client of the store (redis.Client.AddHook), or nil when t
// exports nothing. It measures every command and pipeline by its name only: never a key or an
// argument, which hold session ids. A command gets a span only within a span, such as that of a
// request, so that the sweeps that run every minute do not start traces of their own.
func (t *Telemetry) RedisHook() redis.Hook {
	if !t.Enabled() {
		return nil
	}
	return redisHook{t}
}

type redisHook struct{ t *Telemetry }

func (redisHook) DialHook(next redis.DialHook) redis.DialHook { return next }

func (h redisHook) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		done := h.begin(ctx, strings.ToUpper(cmd.Name()), 0)
		err := next(ctx, cmd)
		done(err)
		return err
	}
}

func (h redisHook) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []redis.Cmder) error {
		op := "PIPELINE"
		if len(cmds) > 0 && strings.EqualFold(cmds[0].Name(), "multi") {
			op = "MULTI"
		}
		done := h.begin(ctx, op, len(cmds))
		err := next(ctx, cmds)
		if err == nil {
			for _, c := range cmds {
				if e := c.Err(); e != nil && !errors.Is(e, redis.Nil) {
					err = e
					break
				}
			}
		}
		done(err)
		return err
	}
}

// begin measures one operation; the function that it returns ends it with its error.
func (h redisHook) begin(ctx context.Context, op string, batch int) func(error) {
	start := time.Now()
	attrs := []attribute.KeyValue{semconv.DBSystemNameRedis, semconv.DBOperationName(op)}
	if batch > 0 {
		attrs = append(attrs, semconv.DBOperationBatchSize(batch))
	}
	var span trace.Span
	if trace.SpanContextFromContext(ctx).IsValid() {
		ctx, span = h.t.tracer.Start(ctx, op, trace.WithSpanKind(trace.SpanKindClient),
			trace.WithTimestamp(start), trace.WithAttributes(attrs...))
	}
	return func(err error) {
		if err != nil && !errors.Is(err, redis.Nil) && !scriptToLoad(op, err) {
			kind := semconv.ErrorTypeKey.String(redisErrorType(err))
			attrs = append(attrs, kind)
			if span != nil {
				span.SetAttributes(kind)
				span.SetStatus(codes.Error, "")
			}
		}
		if span != nil {
			span.End()
		}
		h.t.redis.duration.Record(context.WithoutCancel(ctx), time.Since(start).Seconds(),
			metric.WithAttributes(attrs...))
	}
}

// scriptToLoad is whether err is the NOSCRIPT that Redis answers an EVALSHA with for a script that
// it does not hold, as after a restart. It is no failure: go-redis sends the script with EVAL then.
func scriptToLoad(op string, err error) bool {
	return (op == "EVALSHA" || op == "EVALSHA_RO") && redis.HasErrorPrefix(err, "NOSCRIPT")
}

// redisErrorType names an error by its kind: the first word of an error that Redis answered with
// ("WRONGTYPE", "OOM"), "timeout", "canceled", "network" or "other". Never its text, which may name
// a key.
func redisErrorType(err error) string {
	var rerr redis.Error
	var nerr net.Error
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.As(err, &rerr):
		word, _, _ := strings.Cut(rerr.Error(), " ")
		if word != "" && len(word) <= 20 && strings.ToUpper(word) == word {
			return word
		}
		return "redis"
	case errors.As(err, &nerr):
		return "network"
	}
	return "other"
}
