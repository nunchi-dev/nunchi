package store

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/alicebob/miniredis/v2/server"
	"github.com/redis/go-redis/v9"
)

// rewritingRedis is a Redis that answers INFO with info, and refuses to write its file anew with
// refusal, unless that is "". It counts how often it is asked.
type rewritingRedis struct {
	*miniredis.Miniredis
	info, refusal string
	full          bool
	asked         int
}

func startRewritingRedis(t *testing.T) (*rewritingRedis, *Store) {
	t.Helper()
	r := &rewritingRedis{Miniredis: miniredis.RunT(t)}
	r.Server().SetPreHook(func(c *server.Peer, cmd string, args ...string) bool {
		switch strings.ToUpper(cmd) {
		case "INFO":
			if r.info == "" {
				c.WriteError("NOPERM this user has no permissions to run the 'info' command")
			} else {
				c.WriteBulk("# Persistence\r\n" + r.info)
			}
		case "BGREWRITEAOF":
			if r.asked++; r.refusal != "" {
				c.WriteError(r.refusal)
			} else {
				c.WriteInline("Background append only file rewriting started")
			}
		case "SET", "SETNX":
			if r.full {
				c.WriteError("OOM command not allowed when used memory > 'maxmemory'.")
			}
			return r.full
		default:
			return false
		}
		return true
	})
	return r, r.store(t)
}

// store is a store of another process that shares the Redis.
func (r *rewritingRedis) store(t *testing.T) *Store {
	t.Helper()
	client := redis.NewClient(&redis.Options{Addr: r.Addr()})
	t.Cleanup(func() { _ = client.Close() })
	return New(NewRedisBackend(client, "nunchi:"), NewMemoryBlobs(), Options{})
}

const rewritable = "loading:0\r\naof_enabled:1\r\naof_rewrite_in_progress:0\r\naof_last_bgrewrite_status:ok\r\n"

// Redis is asked to write its append-only file anew when it has one, and what came of the last
// time is told.
func TestRewriteLog(t *testing.T) {
	ctx := context.Background()
	failed := strings.Replace(rewritable, "status:ok", "status:err", 1)
	for _, c := range []struct {
		what, info, refusal string
		full                bool
		asked               int
		want                Rewrite
		fails               bool
	}{
		{"INFO is refused", "", "", false, 0, Rewrite{}, true},
		{"without a file", strings.Replace(failed, "enabled:1", "enabled:0", 1), "", false, 0, Rewrite{}, false},
		{"of a Redis that says nothing of one", "loading:0\r\n", "", false, 0, Rewrite{}, false},
		{"with one", rewritable, "", false, 1, Rewrite{Asked: true}, false},
		{"that could not be written anew", failed, "", false, 1, Rewrite{Asked: true, Failed: true}, false},
		{"while it is", strings.Replace(failed, "progress:0", "progress:1", 1), "", false, 0, Rewrite{Failed: true}, false},
		{"while it begins to be", rewritable, "ERR Background append only file rewriting already in progress", false, 1, Rewrite{Asked: true}, false},
		{"refused", rewritable, "ERR unknown command 'BGREWRITEAOF'", false, 1, Rewrite{}, true},
		{"without memory", rewritable, "", true, 1, Rewrite{Asked: true}, false},
	} {
		r, s := startRewritingRedis(t)
		r.info, r.refusal, r.full = c.info, c.refusal, c.full
		got, err := s.RewriteLog(ctx)
		if got != c.want || (err != nil) != c.fails || r.asked != c.asked {
			t.Errorf("%s: %+v, %v, asked %d times", c.what, got, err, r.asked)
		}
	}
	if got, err := New(NewMemoryBackend(nil), NewMemoryBlobs(), Options{}).RewriteLog(ctx); got != (Rewrite{}) || err != nil {
		t.Errorf("in memory: %+v, %v", got, err)
	}
}

// Of the processes that share a Redis one asks, every time that it comes back.
func TestProcessesShareTheRewrites(t *testing.T) {
	ctx := context.Background()
	r, first := startRewritingRedis(t)
	r.info = rewritable
	stores := []*Store{first, r.store(t), r.store(t)}
	ask := func(s *Store) {
		t.Helper()
		if _, err := s.RewriteLog(ctx); err != nil {
			t.Fatal(err)
		}
	}
	for round := 1; round <= 4; round++ {
		for i, s := range stores {
			ask(s)
			if r.asked != round {
				t.Errorf("process %d in round %d: asked %d times", i, round, r.asked)
			}
			r.FastForward(RewriteEvery / time.Duration(len(stores)))
		}
	}
	// One that has no memory for the key is asked by each.
	r.FastForward(RewriteEvery)
	r.full, r.asked = true, 0
	for _, s := range stores {
		ask(s)
	}
	if r.asked != len(stores) {
		t.Errorf("without memory: asked %d times", r.asked)
	}
}
