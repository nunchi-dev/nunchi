package rtt

import (
	"errors"
	"net"
	"syscall"
)

// ErrUnsupported is returned where TCP_INFO is not available.
var ErrUnsupported = errors.New("rtt: TCP_INFO is only read on Linux")

// TCPInfo is the subset of the kernel's struct tcp_info that Nunchi records. Times are in
// microseconds, as the kernel reports them.
type TCPInfo struct {
	Source        string `json:"source"` // "tcp_info"
	State         uint8  `json:"state"`
	RTTUs         uint32 `json:"rttUs"`
	RTTVarUs      uint32 `json:"rttVarUs"`
	MinRTTUs      uint32 `json:"minRttUs"`
	RcvRTTUs      uint32 `json:"rcvRttUs"`
	SndMSS        uint32 `json:"sndMss"`
	RcvMSS        uint32 `json:"rcvMss"`
	AdvMSS        uint32 `json:"advMss"`
	PMTU          uint32 `json:"pmtu"`
	Options       uint8  `json:"options"` // TCPI_OPT_* bits: 1 timestamps, 2 SACK, 4 wscale, 8 ECN
	Retransmits   uint8  `json:"retransmits"`
	TotalRetrans  uint32 `json:"totalRetrans"`
	SegsIn        uint32 `json:"segsIn"`
	SegsOut       uint32 `json:"segsOut"`
	ReorderingSeg uint32 `json:"reordering"`
}

// Read returns the kernel's TCP_INFO for conn, which must expose its file descriptor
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
