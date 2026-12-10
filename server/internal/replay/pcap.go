package replay

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"math/bits"
	"time"
)

// Link-layer types (https://www.tcpdump.org/linktypes.html) the decoder understands.
const (
	LinkNull     = 0
	LinkEthernet = 1
	LinkRaw      = 101
	LinkLoop     = 108
	LinkLinuxSLL = 113
	LinkIPv4     = 228
	LinkIPv6     = 229
	LinkSLL2     = 276
)

// Packet is one captured frame.
type Packet struct {
	Time     time.Time
	LinkType uint16
	Data     []byte
	// OriginalLength is the frame length on the wire; Data may be shorter (snap length).
	OriginalLength int
}

const (
	pcapMagicMicro = 0xa1b2c3d4
	pcapMagicNano  = 0xa1b23c4d
	pcapngSHB      = 0x0a0d0d0a
	pcapngIDB      = 0x00000001
	pcapngSPB      = 0x00000003
	pcapngEPB      = 0x00000006
	pcapngBOM      = 0x1a2b3c4d
	maxBlockLength = 64 << 20
)

// ReadCapture decodes a classic pcap or a pcapng file (every section and interface).
func ReadCapture(data []byte) ([]Packet, error) {
	if len(data) < 4 {
		return nil, errors.New("capture: file too short")
	}
	if binary.LittleEndian.Uint32(data) == pcapngSHB {
		return readPcapng(data)
	}
	return readPcap(data)
}

func readPcap(data []byte) ([]Packet, error) {
	if len(data) < 24 {
		return nil, errors.New("pcap: truncated global header")
	}
	var order binary.ByteOrder
	nano := false
	switch {
	case binary.LittleEndian.Uint32(data) == pcapMagicMicro:
		order = binary.LittleEndian
	case binary.BigEndian.Uint32(data) == pcapMagicMicro:
		order = binary.BigEndian
	case binary.LittleEndian.Uint32(data) == pcapMagicNano:
		order, nano = binary.LittleEndian, true
	case binary.BigEndian.Uint32(data) == pcapMagicNano:
		order, nano = binary.BigEndian, true
	default:
		return nil, errors.New("capture: neither pcap nor pcapng")
	}
	linkType := uint16(order.Uint32(data[20:24]) & 0xffff)
	var packets []Packet
	for offset := 24; offset < len(data); {
		if offset+16 > len(data) {
			return nil, fmt.Errorf("pcap: truncated record header at %d", offset)
		}
		seconds := int64(order.Uint32(data[offset:]))
		fraction := int64(order.Uint32(data[offset+4:]))
		captured := int(order.Uint32(data[offset+8:]))
		original := int(order.Uint32(data[offset+12:]))
		offset += 16
		if captured < 0 || offset+captured > len(data) {
			return nil, fmt.Errorf("pcap: truncated record at %d", offset)
		}
		if !nano {
			fraction *= 1000
		}
		packets = append(packets, Packet{
			Time:           time.Unix(seconds, fraction).UTC(),
			LinkType:       linkType,
			Data:           data[offset : offset+captured],
			OriginalLength: original,
		})
		offset += captured
	}
	return packets, nil
}

type pcapngInterface struct {
	linkType uint16
	snapLen  uint32
	// ticks per second of the timestamps
	resolution uint64
}

func readPcapng(data []byte) ([]Packet, error) {
	var (
		order      binary.ByteOrder = binary.LittleEndian
		interfaces []pcapngInterface
		packets    []Packet
	)
	for offset := 0; offset < len(data); {
		if offset+12 > len(data) {
			return nil, fmt.Errorf("pcapng: truncated block at %d", offset)
		}
		blockType := order.Uint32(data[offset:])
		if binary.LittleEndian.Uint32(data[offset:]) == pcapngSHB {
			// A section header resets the byte order and the interface list.
			if offset+12 > len(data) {
				return nil, errors.New("pcapng: truncated section header")
			}
			switch {
			case binary.LittleEndian.Uint32(data[offset+8:]) == pcapngBOM:
				order = binary.LittleEndian
			case binary.BigEndian.Uint32(data[offset+8:]) == pcapngBOM:
				order = binary.BigEndian
			default:
				return nil, errors.New("pcapng: bad byte-order magic")
			}
			blockType = pcapngSHB
			interfaces = nil
		}
		length := int(order.Uint32(data[offset+4:]))
		if length < 12 || length%4 != 0 || length > maxBlockLength || offset+length > len(data) {
			return nil, fmt.Errorf("pcapng: bad block length %d at %d", length, offset)
		}
		body := data[offset+8 : offset+length-4]
		switch blockType {
		case pcapngIDB:
			if len(body) < 8 {
				return nil, errors.New("pcapng: truncated interface description")
			}
			iface := pcapngInterface{
				linkType:   order.Uint16(body),
				snapLen:    order.Uint32(body[4:]),
				resolution: 1_000_000,
			}
			resolution, found, err := interfaceResolution(body[8:], order)
			if err != nil {
				return nil, err
			}
			if found {
				iface.resolution = resolution
			}
			interfaces = append(interfaces, iface)
		case pcapngEPB:
			if len(body) < 20 {
				return nil, errors.New("pcapng: truncated enhanced packet")
			}
			id := int(order.Uint32(body))
			if id >= len(interfaces) {
				return nil, fmt.Errorf("pcapng: packet for unknown interface %d", id)
			}
			iface := interfaces[id]
			ticks := uint64(order.Uint32(body[4:]))<<32 | uint64(order.Uint32(body[8:]))
			captured := int(order.Uint32(body[12:]))
			original := int(order.Uint32(body[16:]))
			if captured < 0 || 20+captured > len(body) {
				return nil, errors.New("pcapng: enhanced packet exceeds its block")
			}
			at, err := tickTime(ticks, iface.resolution)
			if err != nil {
				return nil, err
			}
			packets = append(packets, Packet{
				Time:           at,
				LinkType:       iface.linkType,
				Data:           body[20 : 20+captured],
				OriginalLength: original,
			})
		case pcapngSPB:
			if len(interfaces) == 0 || len(body) < 4 {
				return nil, errors.New("pcapng: simple packet without interface")
			}
			original := int(order.Uint32(body))
			captured := min(original, len(body)-4)
			if snap := int(interfaces[0].snapLen); snap > 0 && captured > snap {
				captured = snap
			}
			packets = append(packets, Packet{
				LinkType:       interfaces[0].linkType,
				Data:           body[4 : 4+captured],
				OriginalLength: original,
			})
		}
		offset += length
	}
	return packets, nil
}

// interfaceResolution reads the if_tsresol option (code 9) from interface options: the number of
// timestamp ticks per second, 2^n or 10^n. found is false without the option. A resolution that
// does not fit in 64 bits (2^64 or 10^20 and finer) is an error, never a wrapped value.
func interfaceResolution(options []byte, order binary.ByteOrder) (resolution uint64, found bool, err error) {
	for len(options) >= 4 {
		code := order.Uint16(options)
		length := int(order.Uint16(options[2:]))
		if code == 0 || 4+length > len(options) {
			return 0, false, nil
		}
		if code == 9 && length >= 1 {
			value := options[4]
			exponent := int(value & 0x7f)
			if value&0x80 != 0 {
				if exponent > 63 {
					return 0, false, fmt.Errorf("pcapng: if_tsresol 2^-%d is finer than 64-bit timestamps can count", exponent)
				}
				return 1 << exponent, true, nil
			}
			if exponent > 19 {
				return 0, false, fmt.Errorf("pcapng: if_tsresol 10^-%d is finer than 64-bit timestamps can count", exponent)
			}
			resolution := uint64(1)
			for range exponent {
				resolution *= 10
			}
			return resolution, true, nil
		}
		options = options[4+(length+3)/4*4:]
	}
	return 0, false, nil
}

// tickTime converts a timestamp of ticks at resolution ticks per second (at least 1). The
// sub-second part is computed in 128 bits, so resolutions finer than a nanosecond keep their
// value instead of overflowing.
func tickTime(ticks, resolution uint64) (time.Time, error) {
	seconds := ticks / resolution
	if seconds > math.MaxInt64 {
		return time.Time{}, fmt.Errorf("pcapng: timestamp of %d seconds is out of range", seconds)
	}
	hi, lo := bits.Mul64(ticks%resolution, 1_000_000_000)
	nanos, _ := bits.Div64(hi, lo, resolution) // below 1e9: the remainder is below resolution
	return time.Unix(int64(seconds), int64(nanos)).UTC(), nil
}

// WritePcapng writes packets of one link type as a pcapng file with microsecond timestamps. The
// replay harness uses it to export reassembled flows; tests use it to build captures.
func WritePcapng(w io.Writer, linkType uint16, packets []Packet) error {
	var buf bytes.Buffer
	le := binary.LittleEndian
	block := func(kind uint32, body []byte) {
		padded := (len(body) + 3) / 4 * 4
		length := uint32(12 + padded)
		_ = binary.Write(&buf, le, kind)
		_ = binary.Write(&buf, le, length)
		buf.Write(body)
		buf.Write(make([]byte, padded-len(body)))
		_ = binary.Write(&buf, le, length)
	}
	shb := make([]byte, 16)
	le.PutUint32(shb, pcapngBOM)
	le.PutUint16(shb[4:], 1)
	le.PutUint64(shb[8:], ^uint64(0))
	block(pcapngSHB, shb)
	idb := make([]byte, 8)
	le.PutUint16(idb, linkType)
	le.PutUint32(idb[4:], 262144)
	block(pcapngIDB, idb)
	for _, packet := range packets {
		micros := uint64(packet.Time.UnixMicro())
		epb := make([]byte, 20+len(packet.Data))
		le.PutUint32(epb[4:], uint32(micros>>32))
		le.PutUint32(epb[8:], uint32(micros))
		le.PutUint32(epb[12:], uint32(len(packet.Data)))
		original := packet.OriginalLength
		if original == 0 {
			original = len(packet.Data)
		}
		le.PutUint32(epb[16:], uint32(original))
		copy(epb[20:], packet.Data)
		block(pcapngEPB, epb)
	}
	_, err := w.Write(buf.Bytes())
	return err
}
