//go:build linux

package syncap

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/netip"
	"os"
	"slices"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/nunchi-dev/nunchi/server/internal/syncap/syntest"
)

// TestPacketSourceReportsTypeAndTime reads a SYN on the loopback interface, where a socket sees it
// twice: as it is sent (PACKET_OUTGOING) and as it is received (PACKET_HOST). It needs CAP_NET_RAW
// and skips otherwise.
func TestPacketSourceReportsTypeAndTime(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := uint16(ln.Addr().(*net.TCPAddr).Port)

	src, err := openSource(Config{Interface: "lo", Ports: []uint16{port}, SnapLen: 2048})
	if errors.Is(err, os.ErrPermission) || (err != nil && os.Geteuid() != 0) {
		t.Skipf("no packet socket: %v", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer src.close()
	client, err := net.Dial("tcp4", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	seen := map[uint8]bool{}
	buf := make([]byte, 2048)
	for deadline := time.Now().Add(5 * time.Second); len(seen) < 2 && time.Now().Before(deadline); {
		info, err := src.read(buf)
		if errors.Is(err, errTimeout) {
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		s, err := ParseSYN(buf[:info.n])
		if err != nil || !s.IsSYN() || s.DstPort != port {
			continue
		}
		if d := time.Since(info.at); info.at.IsZero() || d.Abs() > time.Minute {
			t.Errorf("packet type %d: receive time %v", info.pkttype, info.at)
		}
		seen[info.pkttype] = true
	}
	if len(seen) != 2 || !seen[packetHost] || !seen[packetOutgoing] {
		t.Errorf("packet types of the SYN: %v, want %d and %d", seen, packetHost, packetOutgoing)
	}
}

// TestCaptureBoundKeepsOtherHostSYN sends two SYNs from one client address and port to one port
// on the loopback interface, each in a frame sent to another MAC address than the interface's (all
// zeros): the first to an address that the host does not have, the second to 127.0.0.1. The
// kernel marks them as addressed to another host, as a bridge port, a macvlan's lower device or a
// VLAN's parent marks a frame sent to its upper device, and IP drops them, so only packet sockets
// see them. A capture bound to the interface keeps the SYN to the host's address alone. It needs
// CAP_NET_RAW and skips otherwise.
func TestCaptureBoundKeepsOtherHostSYN(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0") // reserves a port that no other traffic uses
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	server := netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), uint16(ln.Addr().(*net.TCPAddr).Port))

	types := make(chan uint8, 16) // the packet type of each packet the socket reads
	c, err := openWith(Config{Interface: "lo", Ports: []uint16{server.Port()}}, func(cfg Config) (source, error) {
		src, err := openSource(cfg)
		if err != nil {
			return nil, err
		}
		return typeReporter{src, types}, nil
	})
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

	lo, err := net.InterfaceByName("lo")
	if err != nil {
		t.Fatal(err)
	}
	fd, err := unix.Socket(unix.AF_PACKET, unix.SOCK_RAW|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	client := netip.MustParseAddrPort("192.0.2.10:51000")
	other := syntest.LinuxSYN(client, netip.AddrPortFrom(netip.MustParseAddr("198.51.100.7"), server.Port())).Bytes()
	syn := syntest.LinuxSYN(client, server).Bytes()
	for _, pkt := range [][]byte{other, syn} {
		// Ethernet header: to 02:00:00:00:00:01, from the interface's address, IPv4.
		frame := append([]byte{2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0x08, 0x00}, pkt...)
		if err := unix.Sendto(fd, frame, 0, &unix.SockaddrLinklayer{Ifindex: lo.Index}); err != nil {
			t.Fatal(err)
		}
	}

	lookupCtx, lookupCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer lookupCancel()
	pkts := c.Lookup(lookupCtx, client, server.Port())
	var seen []uint8
	for len(types) > 0 {
		seen = append(seen, <-types)
	}
	if !slices.Contains(seen, packetOtherHost) || slices.Contains(seen, packetHost) {
		t.Errorf("packet types read = %v, want %d and no %d", seen, packetOtherHost, packetHost)
	}
	if len(pkts) != 1 || !bytes.Equal(pkts[0].Data, syn) {
		t.Errorf("captured %+v, want the SYN sent to %v alone", pkts, server)
	}
}

// typeReporter is a source that sends the packet type of each packet it reads on types, unless
// types is full.
type typeReporter struct {
	source
	types chan<- uint8
}

func (r typeReporter) read(buf []byte) (packetInfo, error) {
	info, err := r.source.read(buf)
	if err == nil {
		select {
		case r.types <- info.pkttype:
		default:
		}
	}
	return info, err
}
