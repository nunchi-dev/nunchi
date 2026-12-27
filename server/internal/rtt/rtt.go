package rtt

import (
	"errors"
	"net"
	"syscall"
)

// ErrUnsupported is returned where the kernel's TCP statistics are not read.
var ErrUnsupported = errors.New("rtt: TCP statistics are read on Linux, macOS and Windows only")

// Sources of a TCPInfo: what the kernel was asked.
const (
	// SourceTCPInfo is Linux's getsockopt TCP_INFO (struct tcp_info).
	SourceTCPInfo = "tcp_info"
	// SourceTCPConnectionInfo is macOS's getsockopt TCP_CONNECTION_INFO (struct
	// tcp_connection_info), whose times are whole milliseconds.
	SourceTCPConnectionInfo = "tcp_connection_info"
	// SourceSIOTCPInfo is Windows's WSAIoctl SIO_TCP_INFO, version 0 (TCP_INFO_v0; Windows 10
	// 1703 and later).
	SourceSIOTCPInfo = "sio_tcp_info"
)

// TCPInfo is what Nunchi records of the kernel's statistics of a TCP connection: Linux's struct
// tcp_info, or the members of macOS's and Windows's that mean the same. Times are in
// microseconds. Unavailable names the members that the source does not have, which are zero
// (none on Linux).
type TCPInfo struct {
	Source string `json:"source"`
	// State is the source's own number for the connection's state: established is 1 on Linux
	// and 4 on macOS and Windows.
	State         uint8    `json:"state"`
	RTTUs         uint32   `json:"rttUs"`
	RTTVarUs      uint32   `json:"rttVarUs"`
	MinRTTUs      uint32   `json:"minRttUs"`
	RcvRTTUs      uint32   `json:"rcvRttUs"`
	SndMSS        uint32   `json:"sndMss"`
	RcvMSS        uint32   `json:"rcvMss"`
	AdvMSS        uint32   `json:"advMss"`
	PMTU          uint32   `json:"pmtu"`
	Options       uint8    `json:"options"` // TCPI_OPT_* bits: 1 timestamps, 2 SACK, 4 wscale, 8 ECN
	Retransmits   uint8    `json:"retransmits"`
	TotalRetrans  uint32   `json:"totalRetrans"`
	SegsIn        uint32   `json:"segsIn"`
	SegsOut       uint32   `json:"segsOut"`
	ReorderingSeg uint32   `json:"reordering"`
	Unavailable   []string `json:"unavailable,omitempty"`
}

// Read returns the kernel's statistics for conn, which must expose its file descriptor
// (*net.TCPConn does; wrappers must be unwrapped by the caller).
func Read(conn net.Conn) (TCPInfo, error) {
	sc, ok := conn.(syscall.Conn)
	if !ok {
		return TCPInfo{}, errors.New("rtt: connection does not expose a file descriptor")
	}
	raw, err := sc.SyscallConn()
	if err != nil {
		return TCPInfo{}, err
	}
	var (
		info    TCPInfo
		readErr error
	)
	if err := raw.Control(func(fd uintptr) { info, readErr = readFD(fd) }); err != nil {
		return TCPInfo{}, err
	}
	return info, readErr
}
