//go:build linux

package syncap_test

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"os"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/syncap"
)

// TestCaptureLoopbackSYN opens a real packet socket on the loopback interface. It needs
// CAP_NET_RAW (root in a container) and skips otherwise, as on unprivileged CI runners.
func TestCaptureLoopbackSYN(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := uint16(ln.Addr().(*net.TCPAddr).Port)

	c, err := syncap.Open(syncap.Config{Interface: "lo", Ports: []uint16{port}})
	if errors.Is(err, os.ErrPermission) || (err != nil && os.Geteuid() != 0) {
		t.Skipf("no packet socket: %v", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	runErr := make(chan error, 1)
	go func() { runErr <- c.Run(ctx) }()
	defer func() {
		cancel()
		if err := <-runErr; err != nil {
			t.Errorf("Run: %v", err)
		}
	}()
	time.Sleep(50 * time.Millisecond) // let the reader start

	client, err := net.Dial("tcp4", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	server, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()

	remote := server.RemoteAddr().(*net.TCPAddr).AddrPort()
	lookupCtx, lookupCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer lookupCancel()
	pkts := c.Lookup(lookupCtx, remote, server.LocalAddr().(*net.TCPAddr).AddrPort())
	if len(pkts) != 1 {
		t.Fatalf("captured %d SYNs for %v -> :%d, want 1", len(pkts), remote, port)
	}
	if d := time.Since(pkts[0].At); d.Abs() > time.Minute {
		t.Errorf("receive time %v is %v from now", pkts[0].At, d)
	}
	syn, err := syncap.ParseSYN(pkts[0].Data)
	if err != nil {
		t.Fatal(err)
	}
	if !syn.IsSYN() || syn.Remote() != netip.AddrPortFrom(remote.Addr().Unmap(), remote.Port()) || syn.DstPort != port {
		t.Errorf("captured %+v", syn)
	}
	if raw := syn.Raw(); raw.MSS == nil || raw.TTL != 64 {
		t.Errorf("unexpected Linux SYN fields: %+v", raw)
	}
}
