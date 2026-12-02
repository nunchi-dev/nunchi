//go:build linux

package syncap

import (
	"errors"
	"fmt"
	"net"
	"sync"

	"golang.org/x/sys/unix"
)

func htons(v uint16) uint16 { return v<<8 | v>>8 }

// packetSource reads from an AF_PACKET SOCK_DGRAM socket, which delivers packets from the network
// header on, for every protocol, on one or all interfaces.
type packetSource struct {
	fd   int
	once sync.Once
}

func openSource(cfg Config) (source, error) {
	// Protocol 0 receives nothing until bind, so no packet bypasses the filter.
	fd, err := unix.Socket(unix.AF_PACKET, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("syncap: packet socket (needs CAP_NET_RAW): %w", err)
	}
	fail := func(err error) (source, error) {
		unix.Close(fd)
		return nil, err
	}
	prog, err := synFilter(cfg.Ports, uint32(cfg.SnapLen))
	if err != nil {
		return fail(err)
	}
	filter := make([]unix.SockFilter, len(prog))
	for i, in := range prog {
		filter[i] = unix.SockFilter{Code: in.Op, Jt: in.Jt, Jf: in.Jf, K: in.K}
	}
	if err := unix.SetsockoptSockFprog(fd, unix.SOL_SOCKET, unix.SO_ATTACH_FILTER,
		&unix.SockFprog{Len: uint16(len(filter)), Filter: &filter[0]}); err != nil {
		return fail(fmt.Errorf("syncap: attach filter: %w", err))
	}
	ifindex := 0
	if cfg.Interface != "" {
		ifi, err := net.InterfaceByName(cfg.Interface)
		if err != nil {
			return fail(err)
		}
		ifindex = ifi.Index
	}
	if err := unix.Bind(fd, &unix.SockaddrLinklayer{Protocol: htons(unix.ETH_P_ALL), Ifindex: ifindex}); err != nil {
		return fail(fmt.Errorf("syncap: bind: %w", err))
	}
	tv := unix.Timeval{Usec: 500_000}
	if err := unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &tv); err != nil {
		return fail(err)
	}
	return &packetSource{fd: fd}, nil
}

func (s *packetSource) read(buf []byte) (int, bool, error) {
	n, from, err := unix.Recvfrom(s.fd, buf, 0)
	if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EINTR) {
		return 0, false, errTimeout
	}
	if err != nil {
		return 0, false, err
	}
	outgoing := false
	if ll, ok := from.(*unix.SockaddrLinklayer); ok {
		outgoing = ll.Pkttype == unix.PACKET_OUTGOING
	}
	return n, outgoing, nil
}

func (s *packetSource) close() error {
	var err error
	s.once.Do(func() { err = unix.Close(s.fd) })
	return err
}
