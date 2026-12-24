package main

import (
	"context"
	"log/slog"
	"os"
	"time"

	"github.com/nunchi-dev/nunchi/server/cmd/nunchi-server/front"
	"github.com/nunchi-dev/nunchi/server/internal/quiccap"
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

// countConnections has counts count the connections that c opens, closes and refuses over TCP,
// and the captures that it does not store. A nil counts leaves c as it is.
func countConnections(c *front.Config, counts *telemetry.Front) {
	if counts == nil {
		return
	}
	open, closed := c.OnOpen, c.OnClose
	c.OnOpen = func(id string) {
		counts.Opened(telemetry.TCP)
		if open != nil {
			open(id)
		}
	}
	c.OnClose = func(id string) {
		if closed != nil {
			closed(id)
		}
		counts.Closed(telemetry.TCP)
	}
	c.Admit = countAdmit(c.Admit, counts, telemetry.TCP)
	c.AdmitCapture = countAdmitCapture(c.AdmitCapture, counts, telemetry.TCP)
}

// countQUIC does for the connections of the HTTP/3 server, over UDP, what countConnections does
// over TCP. It counts each connection served on OnAccept, which pairs with OnClose, and not on
// OnOpen, which leaves out the connections that are not recorded.
func countQUIC(c *quiccap.Config, counts *telemetry.Front) {
	if counts == nil {
		return
	}
	accept, closed := c.OnAccept, c.OnClose
	c.OnAccept = func(id string) {
		counts.Opened(telemetry.UDP)
		if accept != nil {
			accept(id)
		}
	}
	c.OnClose = func(id string) {
		if closed != nil {
			closed(id)
		}
		counts.Closed(telemetry.UDP)
	}
	c.Admit = countAdmit(c.Admit, counts, telemetry.UDP)
	c.AdmitCapture = countAdmitCapture(c.AdmitCapture, counts, telemetry.UDP)
}

func countAdmit(admit func(string) (func(), bool), counts *telemetry.Front, t telemetry.Transport) func(string) (func(), bool) {
	if admit == nil {
		return nil
	}
	return func(remote string) (func(), bool) {
		done, ok := admit(remote)
		if !ok {
			counts.Refused(t)
		}
		return done, ok
	}
}

func countAdmitCapture(admit func(context.Context, string, string, int) bool, counts *telemetry.Front, t telemetry.Transport) func(context.Context, string, string, int) bool {
	if admit == nil {
		return nil
	}
	return func(ctx context.Context, connID, remote string, n int) bool {
		ok := admit(ctx, connID, remote, n)
		if !ok {
			counts.CaptureRefused(t)
		}
		return ok
	}
}
