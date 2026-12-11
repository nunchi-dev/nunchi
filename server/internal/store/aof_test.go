package store

import (
	"context"
	"strings"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/alicebob/miniredis/v2/server"
	"github.com/redis/go-redis/v9"
)

// Redis is asked to write its append-only file anew when it has one, and when something was
// deleted or has expired since the last time.
func TestRewriteLog(t *testing.T) {
	ctx := context.Background()
	mr := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	defer client.Close()
	info := map[string]string{}
	refusal, rewrites := "", 0
	mr.Server().SetPreHook(func(c *server.Peer, cmd string, args ...string) bool {
		switch strings.ToUpper(cmd) {
		case "INFO":
			v, ok := info[strings.ToLower(args[0])]
			if !ok {
				c.WriteError("NOPERM this user has no permissions to run the 'info' command")
			} else {
				c.WriteBulk("# " + args[0] + "\r\n" + v)
			}
			return true
		case "BGREWRITEAOF":
			if rewrites++; refusal != "" {
				c.WriteError(refusal)
			} else {
				c.WriteInline("Background append only file rewriting started")
			}
			return true
		}
		return false
	})
	s := New(NewRedisBackend(client, "nunchi:"), NewMemoryBlobs(), Options{})
	const running = "loading:0\r\naof_enabled:1\r\naof_rewrite_in_progress:0\r\n"
	for _, c := range []struct {
		what                            string
		persistence, expired, deletions string
		refusal                         string
		asked, done, failed             bool
	}{
		{"INFO is refused", "", "", "", "", false, false, true},
		{"without a file", "loading:0\r\naof_enabled:0\r\n", "expired_keys:3\r\n", "cmdstat_del:calls=1,usec=3\r\n", "", false, false, false},
		{"of a Redis that says nothing of one", "loading:0\r\n", "expired_keys:4\r\n", "", "", false, false, false},
		{"when the server starts", running, "expired_keys:5\r\n", "", "", true, true, false},
		{"with nothing new", running, "expired_keys:5\r\n", "", "", false, false, false},
		{"after a deletion", running, "expired_keys:5\r\n", "cmdstat_set:calls=9,usec=3\r\ncmdstat_del:calls=1,usec=3,usec_per_call=3.0\r\n", "", true, true, false},
		{"with nothing new, but time", running, "expired_keys:5\r\n", "cmdstat_del:calls=1,usec=4\r\n", "", false, false, false},
		{"after an expiry, refused", running, "expired_keys:6\r\n", "cmdstat_del:calls=1,usec=4\r\n", "ERR unknown command 'BGREWRITEAOF'", true, false, true},
		{"while one is under way", running, "expired_keys:6\r\n", "cmdstat_del:calls=1,usec=4\r\n", "ERR Background append only file rewriting already in progress", true, false, false},
		{"once it is over", running, "expired_keys:6\r\n", "cmdstat_del:calls=1,usec=4\r\n", "", true, true, false},
		{"of a Redis that was started again", running, "expired_keys:0\r\n", "", "", true, true, false},
	} {
		clear(info)
		if c.persistence != "" {
			info = map[string]string{"persistence": c.persistence, "stats": c.expired, "commandstats": c.deletions}
		}
		refusal, rewrites = c.refusal, 0
		done, err := s.RewriteLog(ctx)
		if done != c.done || (err != nil) != c.failed || (rewrites == 1) != c.asked || rewrites > 1 {
			t.Errorf("%s: %v, %v, asked %d times", c.what, done, err, rewrites)
		}
	}
	if done, err := New(NewMemoryBackend(nil), NewMemoryBlobs(), Options{}).RewriteLog(ctx); done || err != nil {
		t.Errorf("in memory: %v, %v", done, err)
	}
}
