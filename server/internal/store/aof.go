package store

import (
	"context"
	"strings"
	"time"
)

// A Redis with an append-only file notes there what it is told, and what it deletes stays in the
// file until Redis writes it anew, which it does by itself once the file has doubled. So the server
// has it do that every RewriteEvery.

// RewriteEvery is how often the file is written anew.
const RewriteEvery = 10 * time.Minute

// rewriteKey decides which of the processes that share a Redis asks for it. It ends a little before
// the process that set it comes back.
const (
	rewriteKey = "aof:rewrite"
	rewriteTTL = RewriteEvery - 10*time.Second
)

// Rewrite is what came of RewriteLog.
type Rewrite struct {
	// Asked is whether the backend was asked to write its file anew.
	Asked bool
	// Failed is whether the last time that it did so, whoever asked, failed.
	Failed bool
}

// logBackend is a Backend that notes what it is told in a file.
type logBackend interface {
	RewriteLog(ctx context.Context) (Rewrite, error)
}

// RewriteLog has the backend write the file anew in which it notes what it is told, if it has one
// and no other process asked in the last RewriteEvery. To be called that often.
func (s *Store) RewriteLog(ctx context.Context) (Rewrite, error) {
	if b, ok := s.b.(logBackend); ok {
		return b.RewriteLog(ctx)
	}
	return Rewrite{}, nil
}

var _ logBackend = (*RedisBackend)(nil)

// RewriteLog implements logBackend. A Redis without an append-only file is not asked for a rewrite,
// which would create one.
func (b *RedisBackend) RewriteLog(ctx context.Context) (Rewrite, error) {
	info, err := b.c.Info(ctx, "persistence").Result()
	if err != nil || infoField(info, "aof_enabled") != "1" {
		return Rewrite{}, err
	}
	did := Rewrite{Failed: infoField(info, "aof_last_bgrewrite_status") == "err"}
	if infoField(info, "aof_rewrite_in_progress") == "1" {
		return did, nil
	}
	// A Redis without memory refuses the key, and can write its file all the same.
	if first, err := b.SetNX(ctx, rewriteKey, []byte("1"), rewriteTTL); err == nil && !first {
		return did, nil
	}
	if err := b.c.BgRewriteAOF(ctx).Err(); err != nil && !strings.Contains(err.Error(), "already in progress") {
		return did, err
	}
	did.Asked = true
	return did, nil
}

// infoField returns a field of what INFO answers, or "".
func infoField(info, name string) string {
	for line := range strings.Lines(info) {
		if v, ok := strings.CutPrefix(strings.TrimSpace(line), name+":"); ok {
			return v
		}
	}
	return ""
}
