package dnsauth

import (
	"encoding/binary"

	"github.com/miekg/dns"
)

// query is what the server reads of a message: the header, the question when there is one, and
// the OPT record. Anyone can send a message with a forged address, and decoding one whole can take
// a thousand times what reading this takes: a record may name thousands of hosts, each in two bytes.
type query struct {
	*dns.Msg     // Extra holds the OPT record, with the first maxOptions of its options
	options  int // how many the OPT record has
}

// parseQuery reads a query. It is false for what no resolver sends: a response, a message with
// answers or authorities, a question whose name is compressed, or malformed records. Of records
// that are additional and no OPT record (a signature, say) it reads the length.
func parseQuery(raw []byte) (query, bool) {
	const header = 12
	if len(raw) < header {
		return query{}, false
	}
	count := func(i int) int { return int(binary.BigEndian.Uint16(raw[4+2*i:])) }
	bits := binary.BigEndian.Uint16(raw[2:])
	m := &dns.Msg{MsgHdr: dns.MsgHdr{
		Id:                 binary.BigEndian.Uint16(raw),
		Response:           bits&(1<<15) != 0,
		Opcode:             int(bits>>11) & 0xf,
		Authoritative:      bits&(1<<10) != 0,
		Truncated:          bits&(1<<9) != 0,
		RecursionDesired:   bits&(1<<8) != 0,
		RecursionAvailable: bits&(1<<7) != 0,
		Zero:               bits&(1<<6) != 0,
		AuthenticatedData:  bits&(1<<5) != 0,
		CheckingDisabled:   bits&(1<<4) != 0,
		Rcode:              int(bits & 0xf),
	}}
	if m.Response || count(1) != 0 || count(2) != 0 {
		return query{}, false
	}
	q := query{Msg: m}
	if count(0) != 1 {
		return q, true // it gets an error (respond), whatever else is in it
	}
	off, plain := skipName(raw, header)
	if !plain || len(raw) < off+4 {
		return query{}, false
	}
	name, _, err := dns.UnpackDomainName(raw[:off], header)
	if err != nil {
		return query{}, false
	}
	m.Question = []dns.Question{{Name: name, Qtype: binary.BigEndian.Uint16(raw[off:]), Qclass: binary.BigEndian.Uint16(raw[off+2:])}}
	off += 4
	for range count(3) {
		start := off
		end, _ := skipName(raw, off)
		if end == 0 || len(raw) < end+10 {
			return query{}, false
		}
		typ := binary.BigEndian.Uint16(raw[end:])
		rdata := end + 10
		off = rdata + int(binary.BigEndian.Uint16(raw[end+8:]))
		if len(raw) < off {
			return query{}, false
		}
		if typ != dns.TypeOPT {
			continue
		}
		// RFC 6891, section 6.1.1: at most one, of the root.
		if end != start+1 || len(m.Extra) != 0 {
			return query{}, false
		}
		opt, options, ok := parseOPT(raw[start:rdata], raw[rdata:off])
		if !ok {
			return query{}, false
		}
		m.Extra, q.options = []dns.RR{opt}, options
	}
	return q, true
}

// skipName returns the offset after the domain name at off, 0 for none, and whether the name is
// written out, without a compression pointer.
func skipName(b []byte, off int) (end int, plain bool) {
	for off < len(b) {
		n := int(b[off])
		switch {
		case n == 0:
			return off + 1, true
		case n >= 0xc0 && off+2 <= len(b):
			return off + 2, false
		case n >= 0x40:
			return 0, false
		}
		off += 1 + n
	}
	return 0, false
}

// parseOPT reads an OPT record, the bytes up to its data and its data, with the first maxOptions of
// its options, and counts them all.
func parseOPT(head, rdata []byte) (opt *dns.OPT, options int, ok bool) {
	kept := 0
	for off := 0; off < len(rdata); options++ {
		if len(rdata) < off+4 {
			return nil, 0, false
		}
		off += 4 + int(binary.BigEndian.Uint16(rdata[off+2:]))
		if len(rdata) < off {
			return nil, 0, false
		}
		if options < maxOptions {
			kept = off
		}
	}
	b := append(append(make([]byte, 0, len(head)+kept), head...), rdata[:kept]...)
	binary.BigEndian.PutUint16(b[len(head)-2:], uint16(kept))
	rr, _, err := dns.UnpackRR(b, 0)
	opt, ok = rr.(*dns.OPT)
	return opt, options, ok && err == nil
}
