package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"
)

// Module is a part of the server that runs until the server stops: a listener of the front
// server, or a probe module (stun, dnsauth, quiccap) on the sockets that were bound for it at
// start. A probe module gets the evidence store as its store.Recorder, through which it attaches
// evidence to connections and sessions (probes.go).
type Module interface {
	// Name identifies the module in logs and errors.
	Name() string
	// Run serves until ctx is cancelled and returns nil after a clean shutdown.
	Run(ctx context.Context) error
}

// module is a Module from a function.
type module struct {
	name string
	run  func(ctx context.Context) error
}

func (m module) Name() string                  { return m.name }
func (m module) Run(ctx context.Context) error { return m.run(ctx) }

// group runs modules. One that ends before it was asked to, with an error or without, ends the
// server: a probe that is gone must not look like visitors whose browsers did not answer it, and
// what restarts the server (Compose, systemd) is the operator's. Its error is on ended.
type group struct {
	ctx   context.Context
	log   *slog.Logger
	wg    sync.WaitGroup
	ended chan error
}

func newGroup(ctx context.Context, log *slog.Logger) *group {
	return &group{ctx: ctx, log: log, ended: make(chan error, 1)}
}

var errModuleEnded = errors.New("it ended on its own")

// start runs a module.
func (g *group) start(m Module) {
	g.wg.Add(1)
	go func() {
		defer g.wg.Done()
		err := m.Run(g.ctx)
		if g.ctx.Err() != nil { // it was asked to
			if err != nil {
				g.log.Warn("shutdown", "module", m.Name(), "err", err)
			}
			return
		}
		if err == nil {
			err = errModuleEnded
		}
		select {
		case g.ended <- fmt.Errorf("%s: %w", m.Name(), err):
		default: // another one ended first, which is the reason
		}
	}()
}

// wait waits until every module has ended, but no longer than ctx.
func (g *group) wait(ctx context.Context) error {
	done := make(chan struct{})
	go func() { g.wg.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
	}
	select {
	case <-done:
		return nil
	case <-time.After(100 * time.Millisecond): // ctx may have been over before
		return fmt.Errorf("modules still run: %w", ctx.Err())
	}
}
