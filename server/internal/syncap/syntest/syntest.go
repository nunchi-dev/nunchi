// Package syntest builds synthetic TCP SYN packets for tests of syncap and the p0f adapter.
// Test support only.
package syntest

import (
	"encoding/binary"
	"net/netip"
)

// SYN describes a TCP segment to encode as an IPv4 or IPv6 packet (by the address family).
type SYN struct {
	Src, Dst  netip.AddrPort
	TTL       uint8
	TOS       uint8 // IPv4 TOS or IPv6 traffic class
	IPID      uint16
	DF        bool
	MBZ       bool
	FlowLabel uint32
	IPOptions []byte // IPv4 options, padded by the caller to a multiple of 4
	Seq, Ack  uint32
	Flags     uint8 // defaults to SYN
	NS        bool
	Window    uint16
	Urgent    uint16
	Options   []byte // raw TCP options; padded with zeros to a multiple of 4
	Payload   []byte
}

// MSS, WS, SACKOK, TS and NOP encode common TCP options.
func MSS(v uint16) []byte   { return []byte{2, 4, byte(v >> 8), byte(v)} }
func WS(shift uint8) []byte { return []byte{3, 3, shift} }
func SACKOK() []byte        { return []byte{4, 2} }
func NOP() []byte           { return []byte{1} }
func EOL() []byte           { return []byte{0} }
func TS(val, echo uint32) []byte {
	b := []byte{8, 10}
	b = binary.BigEndian.AppendUint32(b, val)
	return binary.BigEndian.AppendUint32(b, echo)
}

// Opts concatenates options.
func Opts(parts ...[]byte) []byte {
	var b []byte
	for _, p := range parts {
		b = append(b, p...)
	}
	return b
}

// Bytes encodes the packet from the IP header on. Checksums are left zero.
func (s SYN) Bytes() []byte {
	flags := s.Flags
	if flags == 0 {
		flags = 0x02
	}
	opts := append([]byte(nil), s.Options...)
	for len(opts)%4 != 0 {
		opts = append(opts, 0)
	}
	doff := 20 + len(opts)
	tcp := make([]byte, 20, doff+len(s.Payload))
	binary.BigEndian.PutUint16(tcp[0:2], s.Src.Port())
	binary.BigEndian.PutUint16(tcp[2:4], s.Dst.Port())
	binary.BigEndian.PutUint32(tcp[4:8], s.Seq)
	binary.BigEndian.PutUint32(tcp[8:12], s.Ack)
	tcp[12] = byte(doff/4) << 4
	if s.NS {
		tcp[12] |= 1
	}
	tcp[13] = flags
	binary.BigEndian.PutUint16(tcp[14:16], s.Window)
	binary.BigEndian.PutUint16(tcp[18:20], s.Urgent)
	tcp = append(tcp, opts...)
	tcp = append(tcp, s.Payload...)

	if s.Src.Addr().Is4() {
		ihl := 20 + len(s.IPOptions)
		ip := make([]byte, 20, ihl+len(tcp))
		ip[0] = 0x40 | byte(ihl/4)
		ip[1] = s.TOS
		binary.BigEndian.PutUint16(ip[2:4], uint16(ihl+len(tcp)))
		binary.BigEndian.PutUint16(ip[4:6], s.IPID)
		var fo uint16
		if s.DF {
			fo |= 0x4000
		}
		if s.MBZ {
			fo |= 0x8000
		}
		binary.BigEndian.PutUint16(ip[6:8], fo)
		ip[8], ip[9] = s.TTL, 6
		src, dst := s.Src.Addr().As4(), s.Dst.Addr().As4()
		copy(ip[12:16], src[:])
		copy(ip[16:20], dst[:])
		ip = append(ip, s.IPOptions...)
		return append(ip, tcp...)
	}
	ip := make([]byte, 40, 40+len(tcp))
	binary.BigEndian.PutUint32(ip[0:4], 6<<28|uint32(s.TOS)<<20|s.FlowLabel&0xfffff)
	binary.BigEndian.PutUint16(ip[4:6], uint16(len(tcp)))
	ip[6], ip[7] = 6, s.TTL
	src, dst := s.Src.Addr().As16(), s.Dst.Addr().As16()
	copy(ip[8:24], src[:])
	copy(ip[24:40], dst[:])
	return append(ip, tcp...)
}

// LinuxSYN is a SYN as Linux sends it: TTL 64, DF, non-zero IP ID, MSS 1460, SACK, timestamps
// and window scale 7, window 64240 (p0f: 4:64+0:0:1460:mss*44,7:mss,sok,ts,nop,ws:df,id+:0).
func LinuxSYN(src, dst netip.AddrPort) SYN {
	return SYN{
		Src: src, Dst: dst, TTL: 64, IPID: 0x5a3c, DF: true, Seq: 0x1c2d3e4f, Window: 64240,
		Options: Opts(MSS(1460), SACKOK(), TS(0x0012d687, 0), NOP(), WS(7)),
	}
}

// WindowsSYN is a SYN as Windows 10/11 sends it
// (p0f: 4:128+0:0:1460:mss*44,8:mss,nop,ws,nop,nop,sok:df,id+:0).
func WindowsSYN(src, dst netip.AddrPort) SYN {
	return SYN{
		Src: src, Dst: dst, TTL: 128, IPID: 0x1b2c, DF: true, Seq: 0x0a0b0c0d, Window: 64240,
		Options: Opts(MSS(1460), NOP(), WS(8), NOP(), NOP(), SACKOK()),
	}
}
