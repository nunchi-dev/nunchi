//go:build darwin

package rtt

import (
	"math"

	"golang.org/x/sys/unix"
)

// readFD reads TCP_CONNECTION_INFO. Its round-trip times are whole milliseconds (tcpi_srtt,
// tcpi_rttvar), so a connection whose RTT is below 1 ms, over loopback or within a network, reads
// 0: that 0 says "under 1 ms", not "none". Its options bits are Linux's.
func readFD(fd uintptr) (TCPInfo, error) {
	ti, err := unix.GetsockoptTCPConnectionInfo(int(fd), unix.IPPROTO_TCP, unix.TCP_CONNECTION_INFO)
	if err != nil {
		return TCPInfo{}, err
	}
	return TCPInfo{
		Source:       SourceTCPConnectionInfo,
		State:        ti.State,
		RTTUs:        msToUs(ti.Srtt),
		RTTVarUs:     msToUs(ti.Rttvar),
		SndMSS:       ti.Maxseg,
		Options:      uint8(ti.Options),
		TotalRetrans: clamp32(ti.Txretransmitpackets),
		SegsIn:       clamp32(ti.Rxpackets),
		SegsOut:      clamp32(ti.Txpackets),
		Unavailable:  []string{"minRttUs", "rcvRttUs", "rcvMss", "advMss", "pmtu", "retransmits", "reordering"},
	}, nil
}

func msToUs(ms uint32) uint32 { return clamp32(uint64(ms) * 1000) }

func clamp32(v uint64) uint32 { return uint32(min(v, math.MaxUint32)) }
