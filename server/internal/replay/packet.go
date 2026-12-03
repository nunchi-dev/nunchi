package replay

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"time"
)

// TCP header flags.
const (
	FlagFIN = 0x01
	FlagSYN = 0x02
	FlagRST = 0x04
	FlagPSH = 0x08
	FlagACK = 0x10
)

// Segment is one decoded TCP segment.
type Segment struct {
	Time    time.Time
	Src     netip.AddrPort
	Dst     netip.AddrPort
	Seq     uint32
	Ack     uint32
	Flags   uint8
	Window  uint16
	TTL     uint8 // IPv4 TTL or IPv6 hop limit
	Options []byte
	Payload []byte
	// Frame is the whole captured frame, kept so that a SYN can be handed on unchanged.
	Frame    []byte
	LinkType uint16
}

// ErrNotTCP marks frames that are not TCP over IPv4 or IPv6 (ARP, UDP, fragments, ...).
var ErrNotTCP = errors.New("not a TCP segment")

// DecodeTCP decodes the IP and TCP headers of a captured frame.
func DecodeTCP(packet Packet) (Segment, error) {
	network, err := networkLayer(packet.LinkType, packet.Data)
	if err != nil {
		return Segment{}, err
	}
	if len(network) < 1 {
		return Segment{}, ErrNotTCP
	}
	var (
		src, dst netip.Addr
		ttl      uint8
		tcp      []byte
	)
	switch network[0] >> 4 {
	case 4:
		if len(network) < 20 {
			return Segment{}, errors.New("ipv4: truncated header")
		}
		headerLen := int(network[0]&0x0f) * 4
		total := int(binary.BigEndian.Uint16(network[2:]))
		if headerLen < 20 || total < headerLen || total > len(network) {
			return Segment{}, errors.New("ipv4: bad lengths")
		}
		if fragment := binary.BigEndian.Uint16(network[6:]); fragment&0x3fff != 0 {
			return Segment{}, ErrNotTCP // fragments are not reassembled
		}
		if network[9] != 6 {
			return Segment{}, ErrNotTCP
		}
		src = netip.AddrFrom4([4]byte(network[12:16]))
		dst = netip.AddrFrom4([4]byte(network[16:20]))
		ttl = network[8]
		tcp = network[headerLen:total]
	case 6:
		if len(network) < 40 {
			return Segment{}, errors.New("ipv6: truncated header")
		}
		payloadLen := int(binary.BigEndian.Uint16(network[4:]))
		if 40+payloadLen > len(network) {
			return Segment{}, errors.New("ipv6: bad payload length")
		}
		src = netip.AddrFrom16([16]byte(network[8:24]))
		dst = netip.AddrFrom16([16]byte(network[24:40]))
		ttl = network[7]
		next, rest := network[6], network[40:40+payloadLen]
		for next != 6 {
			switch next {
			case 0, 43, 60: // hop-by-hop, routing, destination options
				if len(rest) < 8 {
					return Segment{}, errors.New("ipv6: truncated extension header")
				}
				length := (int(rest[1]) + 1) * 8
				if length > len(rest) {
					return Segment{}, errors.New("ipv6: bad extension header")
				}
				next, rest = rest[0], rest[length:]
			default:
				return Segment{}, ErrNotTCP // fragments and other protocols
			}
		}
		tcp = rest
	default:
		return Segment{}, ErrNotTCP
	}
	if len(tcp) < 20 {
		return Segment{}, errors.New("tcp: truncated header")
	}
	offset := int(tcp[12]>>4) * 4
	if offset < 20 || offset > len(tcp) {
		return Segment{}, errors.New("tcp: bad data offset")
	}
	return Segment{
		Time:     packet.Time,
		Src:      netip.AddrPortFrom(src, binary.BigEndian.Uint16(tcp[0:])),
		Dst:      netip.AddrPortFrom(dst, binary.BigEndian.Uint16(tcp[2:])),
		Seq:      binary.BigEndian.Uint32(tcp[4:]),
		Ack:      binary.BigEndian.Uint32(tcp[8:]),
		Flags:    tcp[13],
		Window:   binary.BigEndian.Uint16(tcp[14:]),
		TTL:      ttl,
		Options:  tcp[20:offset],
		Payload:  tcp[offset:],
		Frame:    packet.Data,
		LinkType: packet.LinkType,
	}, nil
}

// networkLayer strips the link-layer header.
func networkLayer(linkType uint16, frame []byte) ([]byte, error) {
	switch linkType {
	case LinkEthernet:
		if len(frame) < 14 {
			return nil, errors.New("ethernet: truncated header")
		}
		etherType, rest := binary.BigEndian.Uint16(frame[12:]), frame[14:]
		for etherType == 0x8100 || etherType == 0x88a8 { // VLAN tags
			if len(rest) < 4 {
				return nil, errors.New("ethernet: truncated VLAN tag")
			}
			etherType, rest = binary.BigEndian.Uint16(rest[2:]), rest[4:]
		}
		if etherType != 0x0800 && etherType != 0x86dd {
			return nil, ErrNotTCP
		}
		return rest, nil
	case LinkRaw, LinkIPv4, LinkIPv6:
		return frame, nil
	case LinkNull, LinkLoop:
		if len(frame) < 4 {
			return nil, errors.New("loopback: truncated header")
		}
		return frame[4:], nil
	case LinkLinuxSLL:
		if len(frame) < 16 {
			return nil, errors.New("sll: truncated header")
		}
		return frame[16:], nil
	case LinkSLL2:
		if len(frame) < 20 {
			return nil, errors.New("sll2: truncated header")
		}
		return frame[20:], nil
	}
	return nil, fmt.Errorf("unsupported link type %d", linkType)
}
