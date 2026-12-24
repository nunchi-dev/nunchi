//go:build linux

package rtt

import "golang.org/x/sys/unix"

func readFD(fd uintptr) (TCPInfo, error) {
	ti, err := unix.GetsockoptTCPInfo(int(fd), unix.IPPROTO_TCP, unix.TCP_INFO)
	if err != nil {
		return TCPInfo{}, err
	}
	return TCPInfo{
		Source:        SourceTCPInfo,
		State:         ti.State,
		RTTUs:         ti.Rtt,
		RTTVarUs:      ti.Rttvar,
		MinRTTUs:      ti.Min_rtt,
		RcvRTTUs:      ti.Rcv_rtt,
		SndMSS:        ti.Snd_mss,
		RcvMSS:        ti.Rcv_mss,
		AdvMSS:        ti.Advmss,
		PMTU:          ti.Pmtu,
		Options:       ti.Options,
		Retransmits:   ti.Retransmits,
		TotalRetrans:  ti.Total_retrans,
		SegsIn:        ti.Segs_in,
		SegsOut:       ti.Segs_out,
		ReorderingSeg: ti.Reordering,
	}, nil
}
