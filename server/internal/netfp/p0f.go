package netfp

import (
	"encoding/binary"
	"errors"
	"strconv"
	"strings"
)

// p0f v3 constants (config.h, tcp.h).
const (
	p0fMaxDist   = 35
	p0fMaxTCPOpt = 24
	p0fMinTCP4   = 40 // sizeof(ipv4_hdr) + sizeof(tcp_hdr)
	p0fMinTCP6   = 60 // sizeof(ipv6_hdr) + sizeof(tcp_hdr)
)

// p0f quirks in the order dump_sig prints them.
var p0fQuirkNames = []string{
	"df", "id+", "id-", "ecn", "0+", "flow", "seq-", "ack+", "ack-", "uptr+", "urgf+", "pushf+",
	"ts1-", "ts2+", "opt+", "exws", "bad",
}

const (
	qDF = 1 << iota
	qNZID
	qZeroID
	qECN
	qNZMBZ
	qFlow
	qZeroSeq
	qNZAck
	qZeroAck
	qNZUrg
	qURG
	qPush
	qOptZeroTS1
	qOptNZTS2
	qOptEOLNZ
	qOptEXWS
	qOptBad
)

var errP0F = errors.New("p0f: packet not fingerprintable")

// p0fPacket mirrors the fields of p0f's packet_data used by dump_sig.
type p0fPacket struct {
	ipVer    int
	ttl      int
	ipOptLen int
	totHdr   int
	win      int
	mss      int
	wscale   int
	ts1      uint32
	quirks   int
	layout   []byte
	eolPad   int
	payLen   int
	tcpFlags uint8
}

// parseP0F parses an IP packet with the rules of p0f 3.09b process.c, including its corner
// cases, so that the signature matches p0f's raw_sig bit for bit.
func parseP0F(b []byte) (*p0fPacket, error) {
	if len(b) < 1 {
		return nil, errP0F
	}
	pk := &p0fPacket{}
	packetLen := len(b)
	var tcp []byte
	switch b[0] >> 4 {
	case 4:
		if packetLen < 20 {
			return nil, errP0F
		}
		hdrLen := int(b[0]&0x0f) * 4
		totLen := int(binary.BigEndian.Uint16(b[2:4]))
		if hdrLen < 20 || totLen > packetLen {
			return nil, errP0F
		}
		packetLen = totLen
		if hdrLen+20 > packetLen || b[9] != 6 {
			return nil, errP0F
		}
		flagsOff := binary.BigEndian.Uint16(b[6:8])
		if flagsOff&^0xc000 != 0 { // anything but DF and MBZ: a fragment
			return nil, errP0F
		}
		pk.ipVer, pk.ipOptLen, pk.ttl = 4, hdrLen-20, int(b[8])
		if b[1]&0x03 != 0 {
			pk.quirks |= qECN
		}
		if flagsOff&0x8000 != 0 {
			pk.quirks |= qNZMBZ
		}
		id := binary.BigEndian.Uint16(b[4:6])
		if flagsOff&0x4000 != 0 {
			pk.quirks |= qDF
			if id != 0 {
				pk.quirks |= qNZID
			}
		} else if id == 0 {
			pk.quirks |= qZeroID
		}
		pk.totHdr = hdrLen
		tcp = b[hdrLen:packetLen]
		packetLen -= hdrLen
	case 6:
		if packetLen < p0fMinTCP6 {
			return nil, errP0F
		}
		totLen := int(binary.BigEndian.Uint16(b[4:6])) + 40
		if totLen > packetLen || b[6] != 6 {
			return nil, errP0F
		}
		packetLen = totLen
		if packetLen < p0fMinTCP6 {
			return nil, errP0F
		}
		verTOS := binary.BigEndian.Uint32(b[0:4])
		pk.ipVer, pk.ttl = 6, int(b[7])
		if verTOS&0xfffff != 0 {
			pk.quirks |= qFlow
		}
		if (verTOS>>20)&0x03 != 0 {
			pk.quirks |= qECN
		}
		pk.totHdr = 40
		tcp = b[40:packetLen]
		packetLen -= 40
	default:
		return nil, errP0F
	}

	doff := int(tcp[12]>>4) * 4
	if doff < 20 || doff > packetLen {
		return nil, errP0F
	}
	pk.totHdr += doff
	flags := tcp[13]
	pk.tcpFlags = flags & 0x17 // SYN | ACK | FIN | RST
	syn, ack, fin, rst := flags&0x02 != 0, flags&0x10 != 0, flags&0x01 != 0, flags&0x04 != 0
	if (syn && (fin || rst)) || (fin && rst) || pk.tcpFlags == 0 {
		return nil, errP0F
	}
	if flags&0xc0 != 0 || tcp[12]&0x01 != 0 { // ECE, CWR or NS
		pk.quirks |= qECN
	}
	if binary.BigEndian.Uint32(tcp[4:8]) == 0 {
		pk.quirks |= qZeroSeq
	}
	if ack {
		if binary.BigEndian.Uint32(tcp[8:12]) == 0 {
			pk.quirks |= qZeroAck
		}
	} else if tcp[8]&0x01 != 0 && !rst {
		// p0f tests `RD32(tcp->ack) & !(flags & RST)`: a bitwise AND with 1, which on the
		// little-endian hosts p0f runs on checks the lowest bit of the first ACK byte only.
		pk.quirks |= qNZAck
	}
	if flags&0x20 != 0 {
		pk.quirks |= qURG
	} else if binary.BigEndian.Uint16(tcp[18:20]) != 0 {
		pk.quirks |= qNZUrg
	}
	if flags&0x08 != 0 {
		pk.quirks |= qPush
	}
	pk.payLen = packetLen - doff
	pk.win = int(binary.BigEndian.Uint16(tcp[14:16]))
	parseP0FOptions(pk, tcp[20:doff])
	return pk, nil
}

// parseP0FOptions walks TCP options exactly like p0f's option loop, abort path included.
func parseP0FOptions(pk *p0fPacket, opts []byte) {
	data, end := 0, len(opts)
	abort := false
loop:
	for data < end && len(pk.layout) < p0fMaxTCPOpt {
		kind := opts[data]
		pk.layout = append(pk.layout, kind)
		data++
		switch kind {
		case 0: // EOL
			pk.eolPad = end - data
			for data < end {
				v := opts[data]
				data++
				if v != 0 {
					break
				}
			}
			if data != end {
				pk.quirks |= qOptEOLNZ
				data = end
			}
		case 1: // NOP
		case 2: // MSS
			if data+3 > end {
				abort = true
				break loop
			}
			if opts[data] != 4 {
				pk.quirks |= qOptBad
			}
			pk.mss = int(binary.BigEndian.Uint16(opts[data+1 : data+3]))
			data += 3
		case 3: // window scale
			if data+2 > end {
				abort = true
				break loop
			}
			if opts[data] != 3 {
				pk.quirks |= qOptBad
			}
			pk.wscale = int(opts[data+1])
			if pk.wscale > 14 {
				pk.quirks |= qOptEXWS
			}
			data += 2
		case 4: // SACK permitted
			if data+1 > end {
				abort = true
				break loop
			}
			if opts[data] != 2 {
				pk.quirks |= qOptBad
			}
			data++
		case 5: // SACK
			if data == end || opts[data] < 10 || opts[data] > 34 || data-1+int(opts[data]) > end {
				abort = true
				break loop
			}
			data += int(opts[data]) - 1
		case 8: // timestamp
			if data+9 > end {
				abort = true
				break loop
			}
			if opts[data] != 10 {
				pk.quirks |= qOptBad
			}
			pk.ts1 = binary.BigEndian.Uint32(opts[data+1 : data+5])
			if pk.ts1 == 0 {
				pk.quirks |= qOptZeroTS1
			}
			if pk.tcpFlags == 0x02 && binary.BigEndian.Uint32(opts[data+5:data+9]) != 0 {
				pk.quirks |= qOptNZTS2
			}
			data += 9
		default:
			if data == end || opts[data] < 2 || opts[data] > 40 || data-1+int(opts[data]) > end {
				abort = true
				break loop
			}
			data += int(opts[data]) - 1
		}
	}
	if abort || data != end {
		pk.quirks |= qOptBad
	}
}

func p0fGuessDist(ttl int) int {
	switch {
	case ttl <= 32:
		return 32 - ttl
	case ttl <= 64:
		return 64 - ttl
	case ttl <= 128:
		return 128 - ttl
	}
	return 255 - ttl
}

// p0fWinMulti is detect_win_multi from fp_tcp.c for a client SYN.
func p0fWinMulti(pk *p0fPacket) (multi int, mtu bool) {
	win, mss := pk.win, pk.mss
	if win == 0 || mss < 100 {
		return -1, false
	}
	type div struct {
		d   int
		mtu bool
	}
	divs := []div{{mss, false}}
	if pk.ts1 != 0 {
		divs = append(divs, div{mss - 12, false})
	}
	divs = append(divs, div{1500 - p0fMinTCP4, false}, div{1500 - p0fMinTCP4 - 12, false})
	if pk.ipVer == 6 {
		divs = append(divs, div{1500 - p0fMinTCP6, false}, div{1500 - p0fMinTCP6 - 12, false})
	}
	divs = append(divs, div{mss + p0fMinTCP4, true}, div{mss + pk.totHdr, true})
	if pk.ipVer == 6 {
		divs = append(divs, div{mss + p0fMinTCP6, true})
	}
	divs = append(divs, div{1500, true})
	for _, d := range divs {
		if d.d != 0 && win%d.d == 0 {
			return win / d.d, d.mtu
		}
	}
	return -1, false
}

// p0fSignature prints dump_sig's raw signature: ver:ttl+dist:olen:mss:wsize,scale:olayout:quirks:pclass.
func p0fSignature(pk *p0fPacket) string {
	var sb strings.Builder
	itoa := strconv.Itoa
	dist := p0fGuessDist(pk.ttl)
	sb.WriteString(itoa(pk.ipVer) + ":" + itoa(pk.ttl) + "+")
	if dist > p0fMaxDist {
		sb.WriteString("?")
	} else {
		sb.WriteString(itoa(dist))
	}
	sb.WriteString(":" + itoa(pk.ipOptLen) + ":" + itoa(pk.mss) + ":")
	if m, mtu := p0fWinMulti(pk); m > 0 {
		if mtu {
			sb.WriteString("mtu*" + itoa(m))
		} else {
			sb.WriteString("mss*" + itoa(m))
		}
	} else {
		sb.WriteString(itoa(pk.win))
	}
	sb.WriteString("," + itoa(pk.wscale) + ":")
	for i, kind := range pk.layout {
		if i > 0 {
			sb.WriteString(",")
		}
		switch kind {
		case 0:
			sb.WriteString("eol+" + itoa(pk.eolPad))
		case 1:
			sb.WriteString("nop")
		case 2:
			sb.WriteString("mss")
		case 3:
			sb.WriteString("ws")
		case 4:
			sb.WriteString("sok")
		case 5:
			sb.WriteString("sack")
		case 8:
			sb.WriteString("ts")
		default:
			sb.WriteString("?" + itoa(int(kind)))
		}
	}
	sb.WriteString(":")
	sb.WriteString(strings.Join(p0fQuirks(pk.quirks), ","))
	if pk.payLen > 0 {
		sb.WriteString(":+")
	} else {
		sb.WriteString(":0")
	}
	return sb.String()
}

func p0fQuirks(q int) []string {
	out := []string{}
	for i, name := range p0fQuirkNames {
		if q&(1<<i) != 0 {
			out = append(out, name)
		}
	}
	return out
}

func computeP0F(in *Inputs) Result {
	if in.SYN == nil {
		return missing(SignalTCPSYN)
	}
	pk, err := parseP0F(in.SYN.Packet)
	if err != nil {
		return Result{Components: map[string]any{"error": err.Error()}, Missing: []string{}}
	}
	sig := p0fSignature(pk)
	return value(sig, map[string]any{
		"ttl":      pk.ttl,
		"ittl":     pk.ttl + p0fGuessDist(pk.ttl),
		"distance": p0fGuessDist(pk.ttl),
		"quirks":   p0fQuirks(pk.quirks),
	})
}
