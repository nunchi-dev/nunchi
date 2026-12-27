//go:build windows

package rtt

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// sioTCPInfo is SIO_TCP_INFO: _WSAIORW(IOC_VENDOR, 39).
const sioTCPInfo = windows.IOC_INOUT | windows.IOC_VENDOR | 39

// tcpInfoV0 is TCP_INFO_v0 (mstcpip.h), laid out as C lays it out.
type tcpInfoV0 struct {
	State             int32
	Mss               uint32
	ConnectionTimeMs  uint64
	TimestampsEnabled uint8
	RttUs             uint32
	MinRttUs          uint32
	BytesInFlight     uint32
	Cwnd              uint32
	SndWnd            uint32
	RcvWnd            uint32
	RcvBuf            uint32
	BytesOut          uint64
	BytesIn           uint64
	BytesReordered    uint32
	BytesRetrans      uint32
	FastRetrans       uint32
	DupAcksIn         uint32
	TimeoutEpisodes   uint32
	SynRetrans        uint8
}

// The layout of mstcpip.h, checked where the package compiles: a size or offset that differs makes
// an array of negative length (review round 1 of #132). Go aligns uint64 to 4 bytes on 386, where C
// aligns it to 8, but every uint64 of the struct is at a multiple of 8 either way.
var (
	_ [unsafe.Sizeof(tcpInfoV0{}) - 88]struct{}
	_ [88 - unsafe.Sizeof(tcpInfoV0{})]struct{}
	_ [unsafe.Offsetof(tcpInfoV0{}.ConnectionTimeMs) - 8]struct{}
	_ [8 - unsafe.Offsetof(tcpInfoV0{}.ConnectionTimeMs)]struct{}
	_ [unsafe.Offsetof(tcpInfoV0{}.RttUs) - 20]struct{}
	_ [20 - unsafe.Offsetof(tcpInfoV0{}.RttUs)]struct{}
	_ [unsafe.Offsetof(tcpInfoV0{}.BytesOut) - 48]struct{}
	_ [48 - unsafe.Offsetof(tcpInfoV0{}.BytesOut)]struct{}
	_ [unsafe.Offsetof(tcpInfoV0{}.SynRetrans) - 84]struct{}
	_ [84 - unsafe.Offsetof(tcpInfoV0{}.SynRetrans)]struct{}
)

// readFD asks for TCP_INFO_v0. It counts bytes where Linux counts segments, and of the options
// it tells timestamps alone, so those members are unavailable.
func readFD(fd uintptr) (TCPInfo, error) {
	var (
		version uint32 // TCP_INFO_v0
		ti      tcpInfoV0
		n       uint32
	)
	err := windows.WSAIoctl(windows.Handle(fd), sioTCPInfo, (*byte)(unsafe.Pointer(&version)), uint32(unsafe.Sizeof(version)),
		(*byte)(unsafe.Pointer(&ti)), uint32(unsafe.Sizeof(ti)), &n, nil, 0)
	if err != nil {
		return TCPInfo{}, err
	}
	if n < uint32(unsafe.Sizeof(ti)) {
		return TCPInfo{}, fmt.Errorf("rtt: SIO_TCP_INFO gave %d bytes of %d", n, unsafe.Sizeof(ti))
	}
	return TCPInfo{
		Source:      SourceSIOTCPInfo,
		State:       uint8(ti.State),
		RTTUs:       ti.RttUs,
		MinRTTUs:    ti.MinRttUs,
		SndMSS:      ti.Mss,
		Unavailable: []string{"rttVarUs", "rcvRttUs", "rcvMss", "advMss", "pmtu", "options", "retransmits", "totalRetrans", "segsIn", "segsOut", "reordering"},
	}, nil
}
