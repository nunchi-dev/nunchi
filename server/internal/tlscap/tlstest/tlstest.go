// Package tlstest builds synthetic TLS ClientHello messages for tests of the capture parsers and
// the fingerprint adapters. It is test support only: nothing here is used by the server.
package tlstest

import "encoding/binary"

// Ext is one extension: type and raw contents.
type Ext struct {
	Type uint16
	Data []byte
}

// Hello describes a ClientHello to encode.
type Hello struct {
	Version      uint16
	Random       []byte // 32 bytes; zero-filled when nil
	SessionID    []byte
	CipherSuites []uint16
	Compression  []byte // defaults to {0}
	Extensions   []Ext
	// NoExtensions omits the extensions block entirely.
	NoExtensions bool
}

// Message encodes the handshake message: type 1, 24-bit length and body.
func (h Hello) Message() []byte {
	body := binary.BigEndian.AppendUint16(nil, h.Version)
	random := h.Random
	if random == nil {
		random = make([]byte, 32)
	}
	body = append(body, random...)
	body = append(body, byte(len(h.SessionID)))
	body = append(body, h.SessionID...)
	body = binary.BigEndian.AppendUint16(body, uint16(2*len(h.CipherSuites)))
	for _, s := range h.CipherSuites {
		body = binary.BigEndian.AppendUint16(body, s)
	}
	compression := h.Compression
	if compression == nil {
		compression = []byte{0}
	}
	body = append(body, byte(len(compression)))
	body = append(body, compression...)
	if !h.NoExtensions {
		var exts []byte
		for _, e := range h.Extensions {
			exts = binary.BigEndian.AppendUint16(exts, e.Type)
			exts = binary.BigEndian.AppendUint16(exts, uint16(len(e.Data)))
			exts = append(exts, e.Data...)
		}
		body = binary.BigEndian.AppendUint16(body, uint16(len(exts)))
		body = append(body, exts...)
	}
	msg := []byte{1, byte(len(body) >> 16), byte(len(body) >> 8), byte(len(body))}
	return append(msg, body...)
}

// Records frames msg as TLS handshake records with the given record version. sizes splits the
// message into fragments of those lengths; the remainder goes into a last record.
func Records(msg []byte, recordVersion uint16, sizes ...int) []byte {
	var out []byte
	for _, n := range sizes {
		if n >= len(msg) {
			break
		}
		out = append(out, Record(0x16, recordVersion, msg[:n])...)
		msg = msg[n:]
	}
	if len(msg) > 0 {
		out = append(out, Record(0x16, recordVersion, msg)...)
	}
	return out
}

// Record frames payload as one TLS record of the given content type and record version.
func Record(contentType byte, recordVersion uint16, payload []byte) []byte {
	out := []byte{contentType, byte(recordVersion >> 8), byte(recordVersion)}
	out = binary.BigEndian.AppendUint16(out, uint16(len(payload)))
	return append(out, payload...)
}

// Alert is one alert record (content type 21) with the given record version, level (1 warning,
// 2 fatal) and description.
func Alert(recordVersion uint16, level, description byte) []byte {
	return Record(0x15, recordVersion, []byte{level, description})
}

func u16list(prefix int, values []uint16) []byte {
	var b []byte
	if prefix == 2 {
		b = binary.BigEndian.AppendUint16(b, uint16(2*len(values)))
	} else {
		b = append(b, byte(2*len(values)))
	}
	for _, v := range values {
		b = binary.BigEndian.AppendUint16(b, v)
	}
	return b
}

func protocols(names []string) []byte {
	var list []byte
	for _, n := range names {
		list = append(list, byte(len(n)))
		list = append(list, n...)
	}
	return append(binary.BigEndian.AppendUint16(nil, uint16(len(list))), list...)
}

// SNI is a server_name extension with one host_name.
func SNI(host string) Ext {
	entry := append([]byte{0}, binary.BigEndian.AppendUint16(nil, uint16(len(host)))...)
	entry = append(entry, host...)
	return Ext{0x0000, append(binary.BigEndian.AppendUint16(nil, uint16(len(entry))), entry...)}
}

// Groups is a supported_groups extension.
func Groups(groups ...uint16) Ext { return Ext{0x000a, u16list(2, groups)} }

// PointFormats is an ec_point_formats extension.
func PointFormats(formats ...byte) Ext {
	return Ext{0x000b, append([]byte{byte(len(formats))}, formats...)}
}

// SigAlgs is a signature_algorithms extension.
func SigAlgs(algs ...uint16) Ext { return Ext{0x000d, u16list(2, algs)} }

// ALPN is an application_layer_protocol_negotiation extension.
func ALPN(protos ...string) Ext { return Ext{0x0010, protocols(protos)} }

// ALPS is an application_settings extension with the given codepoint (0x4469 or 0x44cd).
func ALPS(codepoint uint16, protos ...string) Ext { return Ext{codepoint, protocols(protos)} }

// Versions is a client supported_versions extension.
func Versions(versions ...uint16) Ext { return Ext{0x002b, u16list(1, versions)} }

// KeyShareEntry is one key_share entry with a key of Length zero bytes.
type KeyShareEntry struct {
	Group  uint16
	Length int
}

// KeyShare is a client key_share extension.
func KeyShare(entries ...KeyShareEntry) Ext {
	var list []byte
	for _, e := range entries {
		list = binary.BigEndian.AppendUint16(list, e.Group)
		list = binary.BigEndian.AppendUint16(list, uint16(e.Length))
		list = append(list, make([]byte, e.Length)...)
	}
	return Ext{0x0033, append(binary.BigEndian.AppendUint16(nil, uint16(len(list))), list...)}
}

// PSKModes is a psk_key_exchange_modes extension.
func PSKModes(modes ...byte) Ext { return Ext{0x002d, append([]byte{byte(len(modes))}, modes...)} }

// CompressCertificate is a compress_certificate extension.
func CompressCertificate(algs ...uint16) Ext { return Ext{0x001b, u16list(1, algs)} }

// Padding is a padding extension of n zero bytes.
func Padding(n int) Ext { return Ext{0x0015, make([]byte, n)} }

// Empty is an extension with no contents.
func Empty(t uint16) Ext { return Ext{t, nil} }

// Raw is an extension with the given contents.
func Raw(t uint16, data ...byte) Ext { return Ext{t, data} }

// StatusRequest is an OCSP status_request extension as browsers send it.
func StatusRequest() Ext { return Ext{0x0005, []byte{1, 0, 0, 0, 0}} }

// JA4SpecCiphers are the cipher suites of the example in the JA4 specification
// (FoxIO technical_details/JA4.md), in Chrome's wire order.
var JA4SpecCiphers = []uint16{
	0x1301, 0x1302, 0x1303, 0xc02b, 0xc02f, 0xc02c, 0xc030, 0xcca9, 0xcca8, 0xc013, 0xc014,
	0x009c, 0x009d, 0x002f, 0x0035,
}

// JA4SpecSigAlgs are the signature algorithms of the JA4 specification example.
var JA4SpecSigAlgs = []uint16{0x0403, 0x0804, 0x0401, 0x0503, 0x0805, 0x0501, 0x0806, 0x0601}

// ChromeLike returns a Chrome-style ClientHello whose cipher suites, extensions and signature
// algorithms are those of the JA4 specification example, so that its JA4 is
// t13d1516h2_8daaf6152771_e5627efa2ab1. grease1 and grease2 are the GREASE values Chrome picks per
// connection; extOrder permutes the non-GREASE extensions (nil keeps the default order).
func ChromeLike(grease1, grease2 uint16, extOrder []int) Hello {
	exts := []Ext{
		SNI("lab.example"),
		Empty(0x0017),
		Raw(0xff01, 0),
		Groups(grease1, 0x001d, 0x0017, 0x0018),
		PointFormats(0),
		Empty(0x0023),
		ALPN("h2", "http/1.1"),
		StatusRequest(),
		SigAlgs(JA4SpecSigAlgs...),
		Empty(0x0012),
		KeyShare(KeyShareEntry{grease1, 1}, KeyShareEntry{0x001d, 32}),
		PSKModes(1),
		Versions(grease1, 0x0304, 0x0303),
		CompressCertificate(2),
		ALPS(0x4469, "h2"),
		Padding(201),
	}
	if extOrder != nil {
		permuted := make([]Ext, len(exts))
		for i, j := range extOrder {
			permuted[i] = exts[j]
		}
		exts = permuted
	}
	all := append([]Ext{Empty(grease1)}, exts[:len(exts)-1]...)
	all = append(all, Raw(grease2, 0), exts[len(exts)-1])
	return Hello{
		Version:      0x0303,
		SessionID:    make([]byte, 32),
		CipherSuites: append([]uint16{grease1}, JA4SpecCiphers...),
		Extensions:   all,
	}
}
