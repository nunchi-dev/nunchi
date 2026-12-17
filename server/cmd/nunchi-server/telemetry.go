package main

import (
	"context"
	"log/slog"
	"os"
	"time"

	"github.com/nunchi-dev/nunchi/server/cmd/nunchi-server/front"
	"github.com/nunchi-dev/nunchi/server/internal/telemetry"
)

// startTelemetry exports the server's metrics and traces when the OTEL_* environment variables ask
// for it (telemetry.Settings), and nothing otherwise.
func startTelemetry(ctx context.Context, log *slog.Logger) (*telemetry.Telemetry, error) {
	s, err := telemetry.Read(os.Getenv)
	if err != nil {
		return nil, err
	}
	return telemetry.Start(ctx, s, telemetry.Service{Name: "nunchi-server", Version: version}, log)
}

// stopTelemetry exports what tel still holds, for a few seconds at most.
func stopTelemetry(tel *telemetry.Telemetry, log *slog.Logger) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := tel.Shutdown(ctx); err != nil {
		log.Warn("telemetry: what was not exported yet is lost", "err", err)
	}
}

// countConnections has counts count the connections that c opens, closes and refuses, and the
// captures that it does not store. A nil counts leaves c as it is.
func countConnections(c *front.Config, counts *telemetry.Front) {
	if counts == nil {
		return
	}
	if open := c.OnOpen; open != nil {
		c.OnOpen = func(id string) { counts.Opened(); open(id) }
	} else {
		c.OnOpen = func(string) { counts.Opened() }
	}
	if closed := c.OnClose; closed != nil {
		c.OnClose = func(id string) { closed(id); counts.Closed() }
	} else {
		c.OnClose = func(string) { counts.Closed() }
	}
	if admit := c.Admit; admit != nil {
		c.Admit = func(remote string) (func(), bool) {
			done, ok := admit(remote)
			if !ok {
				counts.Refused()
			}
			return done, ok
		}
	}
	if admit := c.AdmitCapture; admit != nil {
		c.AdmitCapture = func(ctx context.Context, connID, remote string, n int) bool {
			ok := admit(ctx, connID, remote, n)
			if !ok {
				counts.CaptureRefused()
			}
			return ok
		}
	}
}
