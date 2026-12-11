package main

import (
	"context"
	"log/slog"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/alicebob/miniredis/v2/server"
)

// freeAddr is a loopback address that nothing listens at, for now.
func freeAddr(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().String()
}

// A machine that boots starts its containers in no order: the server waits for a Redis that does not
// listen yet, or still reads its data, and then keeps its visits there.
func TestServerWaitsForRedis(t *testing.T) {
	for name, redis := range map[string]func(t *testing.T) (*miniredis.Miniredis, string){
		"that starts after it": func(t *testing.T) (*miniredis.Miniredis, string) {
			addr, mr := freeAddr(t), miniredis.NewMiniRedis()
			t.Cleanup(mr.Close)
			time.AfterFunc(time.Second, func() {
				if err := mr.StartAddr(addr); err != nil {
					t.Error(err)
				}
			})
			return mr, addr
		},
		"that reads its data": func(t *testing.T) (*miniredis.Miniredis, string) {
			mr := miniredis.RunT(t)
			var loading atomic.Bool
			loading.Store(true)
			time.AfterFunc(time.Second, func() { loading.Store(false) })
			mr.Server().SetPreHook(func(c *server.Peer, cmd string, args ...string) bool {
				if loading.Load() && strings.EqualFold(cmd, "PING") {
					c.WriteError("LOADING Redis is loading the dataset in memory")
					return true
				}
				return false
			})
			return mr, mr.Addr()
		},
	} {
		t.Run(name, func(t *testing.T) {
			mr, addr := redis(t)
			s := startServer(t, nil, "-redis", "redis://"+addr+"/0")
			if !strings.Contains(s.logs.String(), "the server waits for it") {
				t.Errorf("the server did not say that it waits:\n%s", s.logs)
			}
			b := s.browser()
			sid := b.session(b.tcp).SID
			if keys := keysOf(mr, "nunchi:sess:{"+sid+"}"); len(keys) == 0 {
				t.Errorf("Redis has nothing of the visit %s: %v", sid, mr.Keys())
			}
		})
	}
}

// The server waits for Redis no longer than -redis-wait, not at all for an answer that will not
// change, and not once it is stopped.
func TestServerWaitsForRedisNoLonger(t *testing.T) {
	// ends runs a server with args, stops it after stop when that is not 0, and tells what it ended
	// with and when.
	ends := func(stop time.Duration, args ...string) (error, time.Duration) {
		t.Helper()
		f, err := parseServe(append([]string{"-listen", "127.0.0.1:0", "-data", t.TempDir(), "-syn-capture", "off"}, args...))
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		if stop > 0 {
			time.AfterFunc(stop, cancel)
		}
		start, done := time.Now(), make(chan error, 1)
		go func() {
			done <- run(ctx, f, slog.New(slog.DiscardHandler), func(*instance) { t.Error("the server started") })
		}()
		select {
		case err := <-done:
			return err, time.Since(start)
		case <-time.After(30 * time.Second):
			t.Fatal("the server does not end")
			return nil, 0
		}
	}
	nobody := "redis://" + freeAddr(t) + "/0"
	if err, took := ends(0, "-redis", nobody, "-redis-wait", "0"); err == nil || !strings.HasPrefix(err.Error(), "redis: ") || took > 5*time.Second {
		t.Errorf("-redis-wait 0: it ended with %v after %v, want at once with an error of Redis", err, took)
	}
	if err, took := ends(0, "-redis", nobody, "-redis-wait", "2s"); err == nil || took < 1500*time.Millisecond || took > 10*time.Second {
		t.Errorf("-redis-wait 2s: it ended with %v after %v, want an error after about 2s", err, took)
	}
	mr := miniredis.RunT(t)
	mr.RequireAuth("secret")
	if err, took := ends(0, "-redis", "redis://"+mr.Addr()+"/0"); err == nil || !strings.Contains(err.Error(), "NOAUTH") || took > 5*time.Second {
		t.Errorf("without the password: it ended with %v after %v, want at once with the answer of Redis", err, took)
	}
	if err, took := ends(time.Second, "-redis", nobody); err != nil || took > 5*time.Second {
		t.Errorf("stopped while it waited: it ended with %v after %v, want nothing soon after", err, took)
	}
}
