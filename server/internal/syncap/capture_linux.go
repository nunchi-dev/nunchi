//go:build linux

package syncap

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// The capture logic names the kernel's packet types itself (capture.go) so that it builds on every
// system. Each of these constants fails to compile if its value differs from the kernel's.
const (
	_ = -uint(packetHost ^ unix.PACKET_HOST)
	_ = -uint(packetBroadcast ^ unix.PACKET_BROADCAST)
	_ = -uint(packetMulticast ^ unix.PACKET_MULTICAST)
	_ = -uint(packetOtherHost ^ unix.PACKET_OTHERHOST)
	_ = -uint(packetOutgoing ^ unix.PACKET_OUTGOING)
)

func htons(v uint16) uint16 { return v<<8 | v>>8 }

// packetSource reads from an AF_PACKET SOCK_DGRAM socket, which delivers packets from the network
// header on, for every protocol, on one or all interfaces, with their packet type and the kernel's
// receive time.
type packetSource struct {
	fd   int
	oob  []byte // control messages: the receive time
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
	// Receive times come from the kernel: the copies of one frame that a socket bound to no
	// interface sees on several devices then carry the same time, however late they are read.
	// Without them, Run stamps packets when it reads them.
	_ = unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_TIMESTAMPNS, 1)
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
	return &packetSource{fd: fd, oob: make([]byte, unix.CmsgSpace(16))}, nil
}

func (s *packetSource) read(buf []byte) (packetInfo, error) {
	n, oobn, _, from, err := unix.Recvmsg(s.fd, buf, s.oob, 0)
	if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EINTR) {
		return packetInfo{}, errTimeout
	}
	if err != nil {
		return packetInfo{}, err
	}
	info := packetInfo{n: n, at: receiveTime(s.oob[:oobn])}
	if ll, ok := from.(*unix.SockaddrLinklayer); ok {
		info.pkttype = ll.Pkttype
	}
	return info, nil
}

// receiveTime returns the time in an SCM_TIMESTAMPNS control message, or the zero time.
func receiveTime(oob []byte) time.Time {
	msgs, err := unix.ParseSocketControlMessage(oob)
	if err != nil {
		return time.Time{}
	}
	for _, m := range msgs {
		if m.Header.Level != unix.SOL_SOCKET || m.Header.Type != unix.SCM_TIMESTAMPNS {
			continue
		}
		switch d := m.Data; len(d) { // struct timespec: two C longs
		case 16:
			return time.Unix(int64(binary.NativeEndian.Uint64(d)), int64(binary.NativeEndian.Uint64(d[8:]))).UTC()
		case 8:
			return time.Unix(int64(int32(binary.NativeEndian.Uint32(d))), int64(int32(binary.NativeEndian.Uint32(d[4:])))).UTC()
		}
	}
	return time.Time{}
}

func (s *packetSource) close() error {
	var err error
	s.once.Do(func() { err = unix.Close(s.fd) })
	return err
}
