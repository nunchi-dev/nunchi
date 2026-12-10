package syncap

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
)

// TCP flag bits.
const (
	FlagFIN = 0x01
	FlagSYN = 0x02
	FlagRST = 0x04
	FlagPSH = 0x08
	FlagACK = 0x10
	FlagURG = 0x20
	FlagECE = 0x40
	FlagCWR = 0x80
)

// ErrNotTCP reports a packet that is not an unfragmented IPv4 or IPv6 TCP segment.
var ErrNotTCP = errors.New("syncap: not an unfragmented TCP/IP packet")

// TCPOption is one TCP option in wire order. Kind 0 (EOL) and 1 (NOP) have no length or data.
type TCPOption struct {
	Kind   uint8  `json:"kind"`
	Length int    `json:"length"`
	Data   []byte `json:"data,omitempty"`
}

// SYN is a decoded TCP segment, normally a SYN. Packet keeps the bytes from the IP header on.
type SYN struct {
	Packet []byte `json:"-"`

	IPVersion int        `json:"ipVersion"`
	Src       netip.Addr `json:"src"`
	Dst       netip.Addr `json:"dst"`
	// TTL is the IPv4 TTL or the IPv6 hop limit.
	TTL uint8 `json:"ttl"`
	// TOS is the IPv4 TOS byte or the IPv6 traffic class (DSCP and ECN bits).
	TOS uint8 `json:"tos"`
	// IPID, DF and MBZ (the reserved IPv4 flag) are IPv4 only.
	IPID       uint16 `json:"ipId"`
	DF         bool   `json:"df"`
	MBZ        bool   `json:"mbz"`
	FlowLabel  uint32 `json:"flowLabel"`
	IPOptLen   int    `json:"ipOptionsLength"`
	IPTotalLen int    `json:"ipTotalLength"`

	SrcPort uint16 `json:"srcPort"`
	DstPort uint16 `json:"dstPort"`
	Seq     uint32 `json:"seq"`
	Ack     uint32 `json:"ack"`
	// DataOffset is the TCP header length in bytes; Reserved holds the 4 bits after it (NS last).
	DataOffset int    `json:"dataOffset"`
	Reserved   uint8  `json:"reserved"`
	Flags      uint8  `json:"flags"`
	Window     uint16 `json:"window"`
	Urgent     uint16 `json:"urgent"`
	// OptionBytes are the raw TCP options; Options decodes them until the first malformed one.
	OptionBytes []byte      `json:"optionBytes"`
	Options     []TCPOption `json:"options"`
	PayloadLen  int         `json:"payloadLength"`
}

// IsSYN reports a SYN without ACK, the first segment of an inbound connection.
func (s *SYN) IsSYN() bool { return s.Flags&(FlagSYN|FlagACK) == FlagSYN }

// Remote returns the client address and port.
func (s *SYN) Remote() netip.AddrPort { return netip.AddrPortFrom(s.Src, s.SrcPort) }

// TCPHeader returns the TCP header bytes, options included.
func (s *SYN) TCPHeader() []byte {
	off := len(s.Packet) - s.PayloadLen - s.DataOffset
	return s.Packet[off : off+s.DataOffset]
}

// ParseSYN decodes an IP packet that carries a TCP segment. IPv6 extension headers are not
// followed: like p0f, only packets whose next header is TCP are accepted.
func ParseSYN(packet []byte) (*SYN, error) {
	if len(packet) < 1 {
		return nil, ErrNotTCP
	}
	s := &SYN{Packet: packet}
	var tcp []byte
	switch packet[0] >> 4 {
	case 4:
		if len(packet) < 20 {
			return nil, ErrNotTCP
		}
		ihl := int(packet[0]&0x0f) * 4
		total := int(binary.BigEndian.Uint16(packet[2:4]))
		if ihl < 20 || total < ihl+20 || total > len(packet) || packet[9] != 6 {
			return nil, ErrNotTCP
		}
		flagsOff := binary.BigEndian.Uint16(packet[6:8])
		if flagsOff&0x3fff != 0 { // MF set or a fragment offset: not the first, whole segment
			return nil, ErrNotTCP
		}
		s.IPVersion, s.TOS, s.TTL = 4, packet[1], packet[8]
		s.IPID = binary.BigEndian.Uint16(packet[4:6])
		s.DF, s.MBZ = flagsOff&0x4000 != 0, flagsOff&0x8000 != 0
		s.Src = netip.AddrFrom4([4]byte(packet[12:16]))
		s.Dst = netip.AddrFrom4([4]byte(packet[16:20]))
		s.IPOptLen, s.IPTotalLen = ihl-20, total
		tcp = packet[ihl:total]
	case 6:
		if len(packet) < 60 || packet[6] != 6 {
			return nil, ErrNotTCP
		}
		total := 40 + int(binary.BigEndian.Uint16(packet[4:6]))
		if total > len(packet) || total < 60 {
			return nil, ErrNotTCP
		}
		vtf := binary.BigEndian.Uint32(packet[0:4])
		s.IPVersion, s.TOS, s.FlowLabel, s.TTL = 6, uint8(vtf>>20), vtf&0xfffff, packet[7]
		s.Src = netip.AddrFrom16([16]byte(packet[8:24]))
		s.Dst = netip.AddrFrom16([16]byte(packet[24:40]))
		s.IPTotalLen = total
		tcp = packet[40:total]
	default:
		return nil, ErrNotTCP
	}
	s.Packet = packet[:s.IPTotalLen]
	doff := int(tcp[12]>>4) * 4
	if doff < 20 || doff > len(tcp) {
		return nil, fmt.Errorf("%w: TCP data offset %d", ErrNotTCP, doff)
	}
	s.SrcPort = binary.BigEndian.Uint16(tcp[0:2])
	s.DstPort = binary.BigEndian.Uint16(tcp[2:4])
	s.Seq = binary.BigEndian.Uint32(tcp[4:8])
	s.Ack = binary.BigEndian.Uint32(tcp[8:12])
	s.DataOffset, s.Reserved, s.Flags = doff, tcp[12]&0x0f, tcp[13]
	s.Window = binary.BigEndian.Uint16(tcp[14:16])
	s.Urgent = binary.BigEndian.Uint16(tcp[18:20])
	s.OptionBytes = tcp[20:doff]
	s.Options = decodeOptions(s.OptionBytes)
	s.PayloadLen = len(tcp) - doff
	return s, nil
}

// decodeOptions splits TCP options in wire order; it stops at EOL or at a malformed option.
func decodeOptions(b []byte) []TCPOption {
	out := []TCPOption{}
	for len(b) > 0 {
		kind := b[0]
		if kind == 0 {
			out = append(out, TCPOption{Kind: 0, Length: 1})
			return out
		}
		if kind == 1 {
			out = append(out, TCPOption{Kind: 1, Length: 1})
			b = b[1:]
			continue
		}
		if len(b) < 2 || int(b[1]) < 2 || int(b[1]) > len(b) {
			return out
		}
		n := int(b[1])
		out = append(out, TCPOption{Kind: kind, Length: n, Data: b[2:n]})
		b = b[n:]
	}
	return out
}

// Raw is the registry view of net.tcp.syn: the fields p0f and JA4T read, in wire terms.
type Raw struct {
	IPVersion     int    `json:"ipVersion"`
	TTL           uint8  `json:"ttl"`
	DF            bool   `json:"df"`
	IPID          uint16 `json:"ipId"`
	TOS           uint8  `json:"tos"`
	FlowLabel     uint32 `json:"flowLabel"`
	IPOptLen      int    `json:"ipOptionsLength"`
	Window        uint16 `json:"window"`
	WindowScale   *int   `json:"windowScale"`
	MSS           *int   `json:"mss"`
	OptionKinds   []int  `json:"optionKinds"`
	TimestampVal  *int64 `json:"timestampValue"`
	TimestampEcho *int64 `json:"timestampEcho"`
	Flags         uint8  `json:"flags"`
	Seq           uint32 `json:"seq"`
	PayloadLen    int    `json:"payloadLength"`
}

// Raw returns the registry view of the segment.
func (s *SYN) Raw() Raw {
	r := Raw{
		IPVersion: s.IPVersion, TTL: s.TTL, DF: s.DF, IPID: s.IPID, TOS: s.TOS, FlowLabel: s.FlowLabel,
		IPOptLen: s.IPOptLen, Window: s.Window, Flags: s.Flags, Seq: s.Seq, PayloadLen: s.PayloadLen,
		OptionKinds: []int{},
	}
	for _, o := range s.Options {
		r.OptionKinds = append(r.OptionKinds, int(o.Kind))
		switch {
		case o.Kind == 2 && len(o.Data) == 2:
			v := int(binary.BigEndian.Uint16(o.Data))
			r.MSS = &v
		case o.Kind == 3 && len(o.Data) == 1:
			v := int(o.Data[0])
			r.WindowScale = &v
		case o.Kind == 8 && len(o.Data) == 8:
			tv, te := int64(binary.BigEndian.Uint32(o.Data[:4])), int64(binary.BigEndian.Uint32(o.Data[4:]))
			r.TimestampVal, r.TimestampEcho = &tv, &te
		}
	}
	return r
}
