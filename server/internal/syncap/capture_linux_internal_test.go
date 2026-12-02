//go:build linux

package syncap

import (
	"errors"
	"net"
	"os"
	"testing"
	"time"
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
