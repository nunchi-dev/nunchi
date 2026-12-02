package syncap

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"time"
)

// Link types (https://www.tcpdump.org/linktypes.html).
const (
	LinkTypeNull     uint16 = 0
	LinkTypeEthernet uint16 = 1
	LinkTypeRaw      uint16 = 101
	LinkTypeLoop     uint16 = 108
	LinkTypeLinuxSLL uint16 = 113
	LinkTypeIPv4     uint16 = 228
	LinkTypeIPv6     uint16 = 229
	LinkTypeSLL2     uint16 = 276
)

// MediaTypePCAPNG is the media type of network/syn.pcapng.
const MediaTypePCAPNG = "application/vnd.tcpdump.pcapng"

// Packet is one captured packet. Data starts at the link layer given by LinkType; packets read
// by Capturer are raw IP (LinkTypeRaw). Capturer keeps a retransmitted SYN as its IP and TCP
// headers only, so Data can be shorter than the length in its IP header; WritePCAPNG records
// such a packet as truncated. At is when the packet arrived: the kernel's receive time for the
// packets Capturer reads.
type Packet struct {
	LinkType uint16
	Data     []byte
	At       time.Time
}

// wireLen returns the length of p on the wire: for a raw IP packet cut short, the length in its
// IP header.
func wireLen(p Packet) int {
	n := len(p.Data)
	switch p.LinkType {
	case LinkTypeRaw, LinkTypeIPv4, LinkTypeIPv6:
		if l := ipLength(p.Data); l > n {
			return l
		}
	}
	return n
}

// ipLength returns the packet length in an IPv4 or IPv6 header, or 0.
func ipLength(b []byte) int {
	switch {
	case len(b) >= 4 && b[0]>>4 == 4:
		return int(binary.BigEndian.Uint16(b[2:4]))
	case len(b) >= 6 && b[0]>>4 == 6:
		return 40 + int(binary.BigEndian.Uint16(b[4:6]))
	}
	return 0
}

const (
	blockSHB  = 0x0A0D0D0A
	blockIDB  = 0x00000001
	blockSPB  = 0x00000003
	blockEPB  = 0x00000006
	byteMagic = 0x1A2B3C4D
)

// WritePCAPNG writes packets as a pcapng section with one interface per link type and
// microsecond timestamps. A raw IP packet shorter than the length in its IP header is written as
// truncated, with that length as its original length. The output is a pure function of the
// packets, so bundles that contain the same SYNs are byte-identical.
func WritePCAPNG(w io.Writer, packets []Packet) error {
	var buf bytes.Buffer
	le := binary.LittleEndian
	block := func(typ uint32, body []byte) {
		total := uint32(12 + len(body))
		buf.Write(le.AppendUint32(nil, typ))
		buf.Write(le.AppendUint32(nil, total))
		buf.Write(body)
		buf.Write(le.AppendUint32(nil, total))
	}
	shb := le.AppendUint32(nil, byteMagic)
	shb = le.AppendUint16(shb, 1)
	shb = le.AppendUint16(shb, 0)
	shb = le.AppendUint64(shb, 0xFFFFFFFFFFFFFFFF)
	block(blockSHB, shb)

	ifaces := map[uint16]uint32{}
	for _, p := range packets {
		if _, ok := ifaces[p.LinkType]; ok {
			continue
		}
		ifaces[p.LinkType] = uint32(len(ifaces))
		idb := le.AppendUint16(nil, p.LinkType)
		idb = le.AppendUint16(idb, 0)
		idb = le.AppendUint32(idb, 0) // no snap length limit
		block(blockIDB, idb)
	}
	for _, p := range packets {
		ts := uint64(p.At.UnixMicro())
		epb := le.AppendUint32(nil, ifaces[p.LinkType])
		epb = le.AppendUint32(epb, uint32(ts>>32))
		epb = le.AppendUint32(epb, uint32(ts))
		epb = le.AppendUint32(epb, uint32(len(p.Data)))
		epb = le.AppendUint32(epb, uint32(wireLen(p)))
		epb = append(epb, p.Data...)
		epb = append(epb, make([]byte, (4-len(p.Data)%4)%4)...)
		block(blockEPB, epb)
	}
	_, err := w.Write(buf.Bytes())
	return err
}

// ErrPCAPNG reports a malformed pcapng file.
var ErrPCAPNG = errors.New("syncap: malformed pcapng")

type iface struct {
	linkType uint16
	tsUnit   time.Duration // duration of one timestamp tick
}

// ReadPCAPNG reads the packets of a pcapng file (all sections; enhanced and simple packet blocks).
// It is meant for lab fixtures and bundle files, not for untrusted multi-gigabyte captures.
func ReadPCAPNG(data []byte) ([]Packet, error) {
	var (
		out    []Packet
		order  binary.ByteOrder = binary.LittleEndian
		ifaces []iface
	)
	for len(data) > 0 {
		if len(data) < 12 {
			return out, fmt.Errorf("%w: truncated block", ErrPCAPNG)
		}
		typ := binary.LittleEndian.Uint32(data[0:4])
		if typ == blockSHB {
			switch binary.LittleEndian.Uint32(data[8:12]) {
			case byteMagic:
				order = binary.LittleEndian
			case 0x4D3C2B1A:
				order = binary.BigEndian
			default:
				return out, fmt.Errorf("%w: byte-order magic", ErrPCAPNG)
			}
			ifaces = ifaces[:0]
		} else {
			typ = order.Uint32(data[0:4])
		}
		total := int(order.Uint32(data[4:8]))
		if total < 12 || total%4 != 0 || total > len(data) {
			return out, fmt.Errorf("%w: block length %d", ErrPCAPNG, total)
		}
		body := data[8 : total-4]
		data = data[total:]
		switch typ {
		case blockIDB:
			if len(body) < 8 {
				return out, fmt.Errorf("%w: interface block", ErrPCAPNG)
			}
			ifc := iface{linkType: order.Uint16(body[0:2]), tsUnit: time.Microsecond}
			for opts := body[8:]; len(opts) >= 4; {
				code, n := order.Uint16(opts[0:2]), int(order.Uint16(opts[2:4]))
				if code == 0 || 4+n > len(opts) {
					break
				}
				if code == 9 && n >= 1 { // if_tsresol
					res := opts[4]
					if res&0x80 == 0 && res <= 9 {
						ifc.tsUnit = time.Duration(pow10(9 - int(res)))
					}
				}
				opts = opts[4+(n+3)/4*4:]
			}
			ifaces = append(ifaces, ifc)
		case blockEPB:
			if len(body) < 20 {
				return out, fmt.Errorf("%w: packet block", ErrPCAPNG)
			}
			id := int(order.Uint32(body[0:4]))
			if id >= len(ifaces) {
				return out, fmt.Errorf("%w: unknown interface %d", ErrPCAPNG, id)
			}
			ts := uint64(order.Uint32(body[4:8]))<<32 | uint64(order.Uint32(body[8:12]))
			capLen := int(order.Uint32(body[12:16]))
			if 20+capLen > len(body) {
				return out, fmt.Errorf("%w: packet length", ErrPCAPNG)
			}
			out = append(out, Packet{
				LinkType: ifaces[id].linkType,
				Data:     append([]byte(nil), body[20:20+capLen]...),
				At:       time.Unix(0, 0).Add(time.Duration(ts) * ifaces[id].tsUnit).UTC(),
			})
		case blockSPB:
			if len(ifaces) == 0 || len(body) < 4 {
				return out, fmt.Errorf("%w: simple packet block", ErrPCAPNG)
			}
			out = append(out, Packet{LinkType: ifaces[0].linkType, Data: append([]byte(nil), body[4:]...)})
		}
	}
	return out, nil
}

func pow10(n int) int64 {
	v := int64(1)
	for range n {
		v *= 10
	}
	return v
}

// IPPacket strips the link-layer header of a frame and returns the IP packet.
func IPPacket(linkType uint16, frame []byte) ([]byte, error) {
	switch linkType {
	case LinkTypeRaw, LinkTypeIPv4, LinkTypeIPv6:
		return frame, nil
	case LinkTypeEthernet:
		off, etherType := 12, uint16(0)
		for {
			if len(frame) < off+2 {
				return nil, ErrNotTCP
			}
			etherType = binary.BigEndian.Uint16(frame[off : off+2])
			if etherType != 0x8100 && etherType != 0x88a8 { // VLAN tags
				break
			}
			off += 4
		}
		if etherType != 0x0800 && etherType != 0x86dd {
			return nil, ErrNotTCP
		}
		return frame[off+2:], nil
	case LinkTypeLinuxSLL:
		if len(frame) < 16 {
			return nil, ErrNotTCP
		}
		return frame[16:], nil
	case LinkTypeSLL2:
		if len(frame) < 20 {
			return nil, ErrNotTCP
		}
		return frame[20:], nil
	case LinkTypeNull, LinkTypeLoop:
		if len(frame) < 4 {
			return nil, ErrNotTCP
		}
		return frame[4:], nil
	}
	return nil, fmt.Errorf("syncap: unsupported link type %d", linkType)
}
