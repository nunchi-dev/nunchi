package quiccap

import (
	"encoding/binary"
	"encoding/hex"
	"errors"
	"strconv"
)

// TLS extension carrying the QUIC transport parameters (RFC 9001, section 8.2), and the draft
// code point some clients still send.
const (
	extQUICTransportParameters      = 0x0039
	extQUICTransportParametersDraft = 0xffa5
	extServerName                   = 0x0000
	extSupportedGroups              = 0x000a
	extPointFormats                 = 0x000b
	extSignatureAlgorithms          = 0x000d
	extALPN                         = 0x0010
	extSupportedVersions            = 0x002b
)

// TransportParameter is one transport parameter in wire order (RFC 9000, section 18). Identifiers
// and integer values are 62-bit varints, beyond the 2^53 that canonical JSON keeps exact (it
// writes every number as a double), so both are strings.
type TransportParameter struct {
	// ID is the identifier in lowercase hex with a 0x prefix, for example "0x2ab2". GREASE
	// identifiers (Chromium sends a random 62-bit one) are usually above 2^53.
	ID string `json:"id"`
	// Value is the raw value in hex.
	Value string `json:"value"`
	// Name is the registered name, when known.
	Name string `json:"name,omitempty"`
	// Int is the decoded value of integer parameters in decimal, for convenience.
	Int string `json:"int,omitempty"`
	// GREASE marks reserved identifiers of the form 31*N+27 (RFC 9000, section 18.1).
	GREASE bool `json:"grease,omitempty"`
}

// helloSummary holds what the capture extracts from the ClientHello itself. Everything else
// (groups, ja4Quic: JA4 with protocol "q") is derived from the capture content by
// the code that handles TCP ClientHellos (W3's tlscap and netfp).
type helloSummary struct {
	Ciphers    []uint16 // cipher suites, and
	Extensions []uint16 // extension types, in wire order
	SNI        string
	ALPN       []string
	Groups     []uint16 // supported_groups, ec_point_formats, signature_algorithms and
	Points     []byte   // supported_versions
	Schemes    []uint16
	Versions   []uint16
	Params     []TransportParameter
	ParamsExt  uint16 // which extension carried the transport parameters
}

var errHello = errors.New("quiccap: malformed ClientHello")

// parseClientHello reads a TLS handshake message of type client_hello.
func parseClientHello(msg []byte) (helloSummary, error) {
	var s helloSummary
	if len(msg) < 4 || msg[0] != 0x01 {
		return s, errHello
	}
	body := msg[4:]
	if int(msg[1])<<16|int(msg[2])<<8|int(msg[3]) != len(body) {
		return s, errHello
	}
	r := reader{b: body}
	r.skip(2 + 32) // legacy_version, random
	r.skip(r.u8()) // legacy_session_id
	ciphers := r.bytes(r.u16())
	r.skip(r.u8()) // legacy_compression_methods
	exts := r.bytes(r.u16())
	if r.err != nil {
		return s, errHello
	}
	s.Ciphers = uint16List(ciphers)
	er := reader{b: exts}
	for len(er.b) > 0 && er.err == nil {
		typ := uint16(er.u16())
		data := er.bytes(er.u16())
		if er.err != nil {
			break
		}
		s.Extensions = append(s.Extensions, typ)
		switch typ {
		case extServerName:
			s.SNI = parseSNI(data)
		case extALPN:
			s.ALPN = parseALPN(data)
		case extSupportedGroups:
			list := reader{b: data}
			s.Groups = uint16List(list.bytes(list.u16()))
		case extSignatureAlgorithms:
			list := reader{b: data}
			s.Schemes = uint16List(list.bytes(list.u16()))
		case extSupportedVersions:
			list := reader{b: data}
			s.Versions = uint16List(list.bytes(list.u8()))
		case extPointFormats:
			list := reader{b: data}
			s.Points = list.bytes(list.u8())
		case extQUICTransportParameters, extQUICTransportParametersDraft:
			if s.Params == nil || typ == extQUICTransportParameters {
				s.Params = parseTransportParameters(data)
				s.ParamsExt = typ
			}
		}
	}
	if er.err != nil {
		return s, errHello
	}
	return s, nil
}

// uint16List reads a list of two-byte values.
func uint16List(b []byte) (out []uint16) {
	for ; len(b) >= 2; b = b[2:] {
		out = append(out, uint16(b[0])<<8|uint16(b[1]))
	}
	return out
}

func parseSNI(data []byte) string {
	r := reader{b: data}
	list := reader{b: r.bytes(r.u16())}
	for len(list.b) > 0 && list.err == nil {
		typ := list.u8()
		name := list.bytes(list.u16())
		if list.err == nil && typ == 0 {
			return string(name)
		}
	}
	return ""
}

func parseALPN(data []byte) []string {
	r := reader{b: data}
	list := reader{b: r.bytes(r.u16())}
	var out []string
	for len(list.b) > 0 && list.err == nil {
		p := list.bytes(list.u8())
		if list.err == nil {
			out = append(out, string(p))
		}
	}
	return out
}

var paramNames = map[uint64]string{
	0x00:       "original_destination_connection_id",
	0x01:       "max_idle_timeout",
	0x02:       "stateless_reset_token",
	0x03:       "max_udp_payload_size",
	0x04:       "initial_max_data",
	0x05:       "initial_max_stream_data_bidi_local",
	0x06:       "initial_max_stream_data_bidi_remote",
	0x07:       "initial_max_stream_data_uni",
	0x08:       "initial_max_streams_bidi",
	0x09:       "initial_max_streams_uni",
	0x0a:       "ack_delay_exponent",
	0x0b:       "max_ack_delay",
	0x0c:       "disable_active_migration",
	0x0d:       "preferred_address",
	0x0e:       "active_connection_id_limit",
	0x0f:       "initial_source_connection_id",
	0x10:       "retry_source_connection_id",
	0x11:       "version_information",
	0x20:       "max_datagram_frame_size",
	0x2ab2:     "grease_quic_bit",
	0x3127:     "google_initial_rtt",
	0x3128:     "google_connection_options",
	0x4752:     "google_version",
	0xff04de1b: "min_ack_delay",
	0xff73db:   "version_information_draft",
}

// integer parameters whose value is a single varint.
var intParams = map[uint64]bool{
	0x01: true, 0x03: true, 0x04: true, 0x05: true, 0x06: true, 0x07: true, 0x08: true, 0x09: true,
	0x0a: true, 0x0b: true, 0x0e: true, 0x20: true, 0x3127: true, 0xff04de1b: true,
}

// parseTransportParameters keeps every parameter in wire order, including GREASE and unknown
// ones; a malformed tail is dropped.
func parseTransportParameters(b []byte) []TransportParameter {
	out := []TransportParameter{}
	for len(b) > 0 {
		id, n1, err := readVarint(b)
		if err != nil {
			break
		}
		length, n2, err := readVarint(b[n1:])
		if err != nil || uint64(len(b)-n1-n2) < length {
			break
		}
		val := b[n1+n2 : n1+n2+int(length)]
		p := TransportParameter{
			ID:     "0x" + strconv.FormatUint(id, 16),
			Value:  hex.EncodeToString(val),
			Name:   paramNames[id],
			GREASE: id >= 27 && (id-27)%31 == 0,
		}
		if intParams[id] {
			if v, n, err := readVarint(val); err == nil && n == len(val) {
				p.Int = strconv.FormatUint(v, 10)
			}
		}
		out = append(out, p)
		b = b[n1+n2+int(length):]
	}
	return out
}

type reader struct {
	b   []byte
	err error
}

func (r *reader) bytes(n int) []byte {
	if r.err != nil || n < 0 || n > len(r.b) {
		r.err = errHello
		return nil
	}
	out := r.b[:n]
	r.b = r.b[n:]
	return out
}

func (r *reader) skip(n int) { r.bytes(n) }

func (r *reader) u8() int {
	b := r.bytes(1)
	if b == nil {
		return 0
	}
	return int(b[0])
}

func (r *reader) u16() int {
	b := r.bytes(2)
	if b == nil {
		return 0
	}
	return int(binary.BigEndian.Uint16(b))
}
