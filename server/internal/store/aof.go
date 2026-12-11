package store

import (
	"context"
	"strings"
)

// A Redis with an append-only file notes there what it is told, and what it deletes stays in the
// file until Redis writes it anew, which it does by itself once the file has doubled. So the server
// has it do that: RewriteLog.

// logBackend is a Backend that notes what it is told in a file.
type logBackend interface {
	// RewriteLog has the file written anew if there is one, and something was deleted, or expired,
	// since the last time that this did. It reports whether it did.
	RewriteLog(ctx context.Context) (bool, error)
}

// RewriteLog has the backend write the file anew in which it notes what it is told, when it has one
// that may hold what is deleted by now. It reports whether the backend does.
func (s *Store) RewriteLog(ctx context.Context) (bool, error) {
	if b, ok := s.b.(logBackend); ok {
		return b.RewriteLog(ctx)
	}
	return false, nil
}

var _ logBackend = (*RedisBackend)(nil)

// RewriteLog implements logBackend. A Redis without an append-only file is not asked for a rewrite,
// which would create one.
func (b *RedisBackend) RewriteLog(ctx context.Context) (bool, error) {
	persistence, err := b.c.Info(ctx, "persistence").Result()
	if err != nil || infoField(persistence, "aof_enabled") != "1" {
		return false, err
	}
	var gone []string // what counts the keys that are gone, whoever deleted them
	for section, field := range map[string]string{"stats": "expired_keys", "commandstats": "cmdstat_del"} {
		info, err := b.c.Info(ctx, section).Result()
		if err != nil {
			return false, err
		}
		calls, _, _ := strings.Cut(infoField(info, field), ",") // calls=12,usec=34,...
		gone = append(gone, field+" "+calls)
	}
	if gone[0] > gone[1] { // a map has no order
		gone[0], gone[1] = gone[1], gone[0]
	}
	since := strings.Join(gone, ", ")
	b.rewriteMu.Lock()
	defer b.rewriteMu.Unlock()
	if since == b.rewritten {
		return false, nil
	}
	switch err := b.c.BgRewriteAOF(ctx).Err(); {
	case err == nil:
		b.rewritten = since
		return true, nil
	case strings.Contains(err.Error(), "already in progress"):
		return false, nil // it may have read what was deleted since: the next call asks again
	default:
		return false, err
	}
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
