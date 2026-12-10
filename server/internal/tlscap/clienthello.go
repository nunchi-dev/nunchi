package tlscap

import (
	"errors"
	"fmt"
	"slices"
)

// Extension types that ParseClientHello decodes. Every other extension is kept as raw bytes.
const (
	ExtServerName              uint16 = 0x0000
	ExtStatusRequest           uint16 = 0x0005
	ExtSupportedGroups         uint16 = 0x000a
	ExtECPointFormats          uint16 = 0x000b
	ExtSignatureAlgorithms     uint16 = 0x000d
	ExtALPN                    uint16 = 0x0010
	ExtPadding                 uint16 = 0x0015
	ExtCompressCertificate     uint16 = 0x001b
	ExtRecordSizeLimit         uint16 = 0x001c
	ExtDelegatedCredentials    uint16 = 0x0022
	ExtSessionTicket           uint16 = 0x0023
	ExtPreSharedKey            uint16 = 0x0029
	ExtEarlyData               uint16 = 0x002a
	ExtSupportedVersions       uint16 = 0x002b
	ExtPSKKeyExchangeModes     uint16 = 0x002d
	ExtSignatureAlgorithmsCert uint16 = 0x0032
	ExtKeyShare                uint16 = 0x0033
	ExtApplicationSettingsOld  uint16 = 0x4469 // ALPS, codepoint 17513
	ExtApplicationSettings     uint16 = 0x44cd // ALPS, codepoint 17613
	ExtEncryptedClientHello    uint16 = 0xfe0d
	ExtRenegotiationInfo       uint16 = 0xff01
)

// ErrMalformed reports a ClientHello whose framing (lengths of the fixed fields, the cipher
// suite list or the extensions block) is invalid, which crypto/tls refuses too, or whose 24-bit
// length does not match the input. Deviations that crypto/tls tolerates are not fatal: malformed
// contents of a single extension are listed in ClientHello.Malformed, and a session id above 32
// bytes sets ClientHello.SessionIDTooLong.
var ErrMalformed = errors.New("tlscap: malformed ClientHello")

// maxSessionIDLen is the longest legacy_session_id that TLS allows; crypto/tls accepts up to 255
// bytes and echoes them in its ServerHello.
const maxSessionIDLen = 32

// IsGREASE reports whether v is a GREASE value (RFC 8701): 0x0a0a, 0x1a1a, ..., 0xfafa.
func IsGREASE(v uint16) bool {
	return v&0x0f0f == 0x0a0a && v>>8 == v&0xff
}

// Extension is one ClientHello extension with its raw contents.
type Extension struct {
	Type uint16
	Data []byte
}

// KeyShare is one key_share entry; only the key length is kept outside the raw bytes.
type KeyShare struct {
	Group  uint16 `json:"group"`
	Length int    `json:"length"`
}

// PSKIdentity is one pre_shared_key identity (session resumption, net.tls.resumption).
type PSKIdentity struct {
	Length              int    `json:"length"`
	ObfuscatedTicketAge uint32 `json:"obfuscatedTicketAge"`
}

// ECH is the decoded header of an encrypted_client_hello extension (draft-ietf-tls-esni). A
// GREASE ECH extension looks the same as a real one on the wire.
type ECH struct {
	Type          uint8  `json:"type"`
	KDF           uint16 `json:"kdf,omitempty"`
	AEAD          uint16 `json:"aead,omitempty"`
	ConfigID      uint8  `json:"configId,omitempty"`
	EncLength     int    `json:"encLength,omitempty"`
	PayloadLength int    `json:"payloadLength,omitempty"`
}

// ClientHello is a decoded ClientHello. Lists keep wire order and GREASE values.
type ClientHello struct {
	// Version is legacy_version from the message body.
	Version            uint16
	Random             []byte
	SessionID          []byte
	CipherSuites       []uint16
	CompressionMethods []uint8
	// HasExtensions is false when the message carries no extensions block at all.
	HasExtensions bool
	Extensions    []Extension
	// TrailingData counts bytes after the extensions block; well-formed messages have none.
	TrailingData int
	// SessionIDTooLong reports a SessionID above the 32 bytes that TLS allows.
	SessionIDTooLong bool

	ServerName              string
	SupportedGroups         []uint16
	ECPointFormats          []uint8
	SignatureAlgorithms     []uint16
	SignatureAlgorithmsCert []uint16
	ALPN                    []string
	SupportedVersions       []uint16
	KeyShares               []KeyShare
	PSKKeyExchangeModes     []uint8
	CompressCertificate     []uint16
	ApplicationSettings     []string
	DelegatedCredentials    []uint16
	// RecordSizeLimit is 0 when the extension is absent.
	RecordSizeLimit uint16
	// PaddingLength is the length of the padding extension, nil when absent.
	PaddingLength *int
	// SessionTicketLength is the length of the session_ticket extension (0: empty or absent).
	SessionTicketLength int
	PSKIdentities       []PSKIdentity
	PSKBinders          int
	ECH                 *ECH
	// Malformed lists extension types whose contents did not decode. Their raw bytes are kept.
	Malformed []uint16
}

// ExtensionTypes returns the extension types in wire order, GREASE included.
func (ch *ClientHello) ExtensionTypes() []uint16 {
	types := make([]uint16, len(ch.Extensions))
	for i, e := range ch.Extensions {
		types[i] = e.Type
	}
	return types
}

// Has reports whether the ClientHello carries an extension of type t.
func (ch *ClientHello) Has(t uint16) bool {
	for _, e := range ch.Extensions {
		if e.Type == t {
			return true
		}
	}
	return false
}

// ParseClientHello decodes a ClientHello handshake message (type, 24-bit length and body), as
// stored in Capture.Message. It decodes every message that crypto/tls's server accepts, and more.
func ParseClientHello(msg []byte) (*ClientHello, error) {
	if len(msg) < handshakeHeaderLen || msg[0] != handshakeTypeClientHello {
		return nil, ErrNotClientHello
	}
	bodyLen := int(msg[1])<<16 | int(msg[2])<<8 | int(msg[3])
	if bodyLen != len(msg)-handshakeHeaderLen {
		return nil, fmt.Errorf("%w: body length %d, have %d bytes", ErrMalformed, bodyLen, len(msg)-handshakeHeaderLen)
	}
	r := cursor(msg[handshakeHeaderLen:])
	ch := &ClientHello{}
	var ok bool
	if ch.Version, ok = r.u16(); !ok {
		return nil, fmt.Errorf("%w: truncated version", ErrMalformed)
	}
	if ch.Random, ok = r.bytes(32); !ok {
		return nil, fmt.Errorf("%w: truncated random", ErrMalformed)
	}
	if ch.SessionID, ok = r.vec8(); !ok {
		return nil, fmt.Errorf("%w: truncated session id", ErrMalformed)
	}
	ch.SessionIDTooLong = len(ch.SessionID) > maxSessionIDLen
	suites, ok := r.vec16()
	if !ok || len(suites)%2 != 0 {
		return nil, fmt.Errorf("%w: cipher suites", ErrMalformed)
	}
	ch.CipherSuites = u16s(suites)
	if ch.CompressionMethods, ok = r.vec8(); !ok {
		return nil, fmt.Errorf("%w: compression methods", ErrMalformed)
	}
	if r.empty() {
		return ch, nil
	}
	exts, ok := r.vec16()
	if !ok {
		return nil, fmt.Errorf("%w: extensions block", ErrMalformed)
	}
	ch.HasExtensions = true
	ch.TrailingData = len(r)
	er := cursor(exts)
	ch.Extensions = []Extension{}
	for !er.empty() {
		t, ok1 := er.u16()
		data, ok2 := er.vec16()
		if !ok1 || !ok2 {
			return nil, fmt.Errorf("%w: extension framing", ErrMalformed)
		}
		ch.Extensions = append(ch.Extensions, Extension{Type: t, Data: data})
	}
	seen := make(map[uint16]bool, len(ch.Extensions))
	for _, e := range ch.Extensions {
		if seen[e.Type] {
			continue // a repeated extension is kept in Extensions; the first one is decoded
		}
		seen[e.Type] = true
		if !ch.decodeExtension(e) {
			ch.Malformed = append(ch.Malformed, e.Type)
		}
	}
	return ch, nil
}

// decodeExtension decodes the contents of one extension; it returns false when they are
// malformed.
func (ch *ClientHello) decodeExtension(e Extension) bool {
	r := cursor(e.Data)
	switch e.Type {
	case ExtServerName:
		list, ok := r.vec16()
		if !ok || !r.empty() {
			return false
		}
		lr := cursor(list)
		for !lr.empty() {
			nameType, ok1 := lr.u8()
			name, ok2 := lr.vec16()
			if !ok1 || !ok2 {
				return false
			}
			if nameType == 0 && ch.ServerName == "" {
				ch.ServerName = string(name)
			}
		}
		return true
	case ExtSupportedGroups:
		ch.SupportedGroups, r = r.u16vec16()
		return ch.SupportedGroups != nil && r.empty()
	case ExtECPointFormats:
		v, ok := r.vec8()
		ch.ECPointFormats = slices.Clone(v)
		return ok && r.empty()
	case ExtSignatureAlgorithms:
		ch.SignatureAlgorithms, r = r.u16vec16()
		return ch.SignatureAlgorithms != nil && r.empty()
	case ExtSignatureAlgorithmsCert:
		ch.SignatureAlgorithmsCert, r = r.u16vec16()
		return ch.SignatureAlgorithmsCert != nil && r.empty()
	case ExtALPN:
		ch.ALPN, r = r.protocolList()
		return ch.ALPN != nil && r.empty()
	case ExtApplicationSettings, ExtApplicationSettingsOld:
		protos, rest := r.protocolList()
		if protos == nil || !rest.empty() {
			return false
		}
		ch.ApplicationSettings = append(ch.ApplicationSettings, protos...)
		return true
	case ExtSupportedVersions:
		list, ok := r.vec8()
		if !ok || !r.empty() || len(list)%2 != 0 {
			return false
		}
		ch.SupportedVersions = u16s(list)
		return true
	case ExtKeyShare:
		list, ok := r.vec16()
		if !ok || !r.empty() {
			return false
		}
		lr := cursor(list)
		ch.KeyShares = []KeyShare{}
		for !lr.empty() {
			group, ok1 := lr.u16()
			key, ok2 := lr.vec16()
			if !ok1 || !ok2 {
				return false
			}
			ch.KeyShares = append(ch.KeyShares, KeyShare{Group: group, Length: len(key)})
		}
		return true
	case ExtPSKKeyExchangeModes:
		v, ok := r.vec8()
		ch.PSKKeyExchangeModes = slices.Clone(v)
		return ok && r.empty()
	case ExtCompressCertificate:
		list, ok := r.vec8()
		if !ok || !r.empty() || len(list)%2 != 0 {
			return false
		}
		ch.CompressCertificate = u16s(list)
		return true
	case ExtDelegatedCredentials:
		ch.DelegatedCredentials, r = r.u16vec16()
		return ch.DelegatedCredentials != nil && r.empty()
	case ExtRecordSizeLimit:
		v, ok := r.u16()
		ch.RecordSizeLimit = v
		return ok && r.empty()
	case ExtPadding:
		n := len(e.Data)
		ch.PaddingLength = &n
		return true
	case ExtSessionTicket:
		ch.SessionTicketLength = len(e.Data)
		return true
	case ExtPreSharedKey:
		ids, ok1 := r.vec16()
		binders, ok2 := r.vec16()
		if !ok1 || !ok2 || !r.empty() {
			return false
		}
		ir := cursor(ids)
		ch.PSKIdentities = []PSKIdentity{}
		for !ir.empty() {
			id, okID := ir.vec16()
			age, okAge := ir.u32()
			if !okID || !okAge {
				return false
			}
			ch.PSKIdentities = append(ch.PSKIdentities, PSKIdentity{Length: len(id), ObfuscatedTicketAge: age})
		}
		br := cursor(binders)
		for !br.empty() {
			if _, ok := br.vec8(); !ok {
				return false
			}
			ch.PSKBinders++
		}
		return true
	case ExtEncryptedClientHello:
		t, ok := r.u8()
		if !ok {
			return false
		}
		ech := &ECH{Type: t}
		ch.ECH = ech
		if t != 0 { // inner ClientHello marker: no further fields
			return r.empty()
		}
		kdf, ok1 := r.u16()
		aead, ok2 := r.u16()
		cfg, ok3 := r.u8()
		enc, ok4 := r.vec16()
		payload, ok5 := r.vec16()
		if !ok1 || !ok2 || !ok3 || !ok4 || !ok5 || !r.empty() {
			return false
		}
		ech.KDF, ech.AEAD, ech.ConfigID, ech.EncLength, ech.PayloadLength = kdf, aead, cfg, len(enc), len(payload)
		return true
	}
	return true
}

// cursor reads big-endian TLS fields without panicking on truncated input.
type cursor []byte

func (c *cursor) empty() bool { return len(*c) == 0 }

func (c *cursor) bytes(n int) ([]byte, bool) {
	if n < 0 || len(*c) < n {
		return nil, false
	}
	v := (*c)[:n:n]
	*c = (*c)[n:]
	return v, true
}

func (c *cursor) u8() (uint8, bool) {
	b, ok := c.bytes(1)
	if !ok {
		return 0, false
	}
	return b[0], true
}

func (c *cursor) u16() (uint16, bool) {
	b, ok := c.bytes(2)
	if !ok {
		return 0, false
	}
	return uint16(b[0])<<8 | uint16(b[1]), true
}

func (c *cursor) u32() (uint32, bool) {
	b, ok := c.bytes(4)
	if !ok {
		return 0, false
	}
	return uint32(b[0])<<24 | uint32(b[1])<<16 | uint32(b[2])<<8 | uint32(b[3]), true
}

func (c *cursor) vec8() ([]byte, bool) {
	n, ok := c.u8()
	if !ok {
		return nil, false
	}
	return c.bytes(int(n))
}

func (c *cursor) vec16() ([]byte, bool) {
	n, ok := c.u16()
	if !ok {
		return nil, false
	}
	return c.bytes(int(n))
}

// u16vec16 reads a 16-bit length-prefixed list of uint16 values. It returns nil (and the
// unchanged cursor contents are irrelevant) when the list is malformed.
func (c cursor) u16vec16() ([]uint16, cursor) {
	list, ok := c.vec16()
	if !ok || len(list)%2 != 0 {
		return nil, c
	}
	return u16s(list), c
}

// protocolList reads a 16-bit length-prefixed list of 8-bit length-prefixed strings (ALPN,
// ALPS). It returns nil when the list is malformed.
func (c cursor) protocolList() ([]string, cursor) {
	list, ok := c.vec16()
	if !ok {
		return nil, c
	}
	lr := cursor(list)
	protos := []string{}
	for !lr.empty() {
		p, ok := lr.vec8()
		if !ok {
			return nil, c
		}
		protos = append(protos, string(p))
	}
	return protos, c
}

func u16s(b []byte) []uint16 {
	v := make([]uint16, len(b)/2)
	for i := range v {
		v[i] = uint16(b[2*i])<<8 | uint16(b[2*i+1])
	}
	return v
}
