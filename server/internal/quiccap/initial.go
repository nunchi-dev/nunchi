package quiccap

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/binary"
	"errors"
)

// QUIC versions whose Initial packets can be decrypted.
const (
	Version1 uint32 = 0x00000001 // RFC 9000
	Version2 uint32 = 0x6b3343cf // RFC 9369
)

var (
	saltV1 = []byte{0x38, 0x76, 0x2c, 0xf7, 0xf5, 0x59, 0x34, 0xb3, 0x4d, 0x17, 0x9a, 0xe6, 0xa4, 0xc8, 0x0c, 0xad, 0xcc, 0xbb, 0x7f, 0x0a}
	saltV2 = []byte{0x0d, 0xed, 0xe3, 0xde, 0xf7, 0x00, 0xa6, 0xdb, 0x81, 0x93, 0x81, 0xbe, 0x6e, 0x26, 0x9d, 0xcb, 0xf9, 0xbd, 0x2e, 0xd9}
)

var (
	errNotInitial = errors.New("quiccap: not a client Initial packet")
	errShort      = errors.New("quiccap: truncated packet")
	errDecrypt    = errors.New("quiccap: Initial packet does not decrypt")
)

// packetType returns the long-header packet type name for version and the two type bits.
func packetType(version uint32, bits byte) string {
	names := [4]string{"initial", "0rtt", "handshake", "retry"}
	if version == Version2 {
		names = [4]string{"retry", "initial", "0rtt", "handshake"}
	}
	return names[bits&0x03]
}

func supported(version uint32) bool { return version == Version1 || version == Version2 }

// initialKeys protects client Initial packets of one connection (RFC 9001, section 5.2).
type initialKeys struct {
	aead cipher.AEAD
	iv   []byte
	hp   cipher.Block
}

func newInitialKeys(version uint32, dcid []byte) (*initialKeys, error) {
	salt, prefix := saltV1, "quic "
	if version == Version2 {
		salt, prefix = saltV2, "quicv2 "
	}
	initial, err := hkdf.Extract(sha256.New, dcid, salt)
	if err != nil {
		return nil, err
	}
	client, err := expandLabel(initial, "client in", 32)
	if err != nil {
		return nil, err
	}
	key, err := expandLabel(client, prefix+"key", 16)
	if err != nil {
		return nil, err
	}
	iv, err := expandLabel(client, prefix+"iv", 12)
	if err != nil {
		return nil, err
	}
	hpKey, err := expandLabel(client, prefix+"hp", 16)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	hp, err := aes.NewCipher(hpKey)
	if err != nil {
		return nil, err
	}
	return &initialKeys{aead: aead, iv: iv, hp: hp}, nil
}

// expandLabel is HKDF-Expand-Label from TLS 1.3 (RFC 8446, section 7.1) with an empty context.
func expandLabel(secret []byte, label string, length int) ([]byte, error) {
	full := "tls13 " + label
	info := make([]byte, 0, 4+len(full))
	info = binary.BigEndian.AppendUint16(info, uint16(length))
	info = append(info, byte(len(full)))
	info = append(info, full...)
	info = append(info, 0)
	return hkdf.Expand(sha256.New, secret, string(info), length)
}

// longHeader is the parsed header of one long-header packet in a datagram.
type longHeader struct {
	first    byte // still protected
	version  uint32
	typ      string
	dcid     []byte
	scid     []byte
	tokenLen int
	pnOffset int // offset of the packet number
	end      int // offset just past the packet (from the Length field)
}

// parseLongHeader parses the long header at the start of b. It does not remove header
// protection.
func parseLongHeader(b []byte) (longHeader, error) {
	var h longHeader
	if len(b) < 7 || b[0]&0x80 == 0 {
		return h, errNotInitial
	}
	h.first = b[0]
	h.version = binary.BigEndian.Uint32(b[1:5])
	if h.version == 0 {
		return h, errNotInitial // version negotiation
	}
	h.typ = packetType(h.version, b[0]>>4)
	off := 5
	readCID := func() ([]byte, bool) {
		if off >= len(b) {
			return nil, false
		}
		n := int(b[off])
		off++
		if n > 20 || off+n > len(b) {
			return nil, false
		}
		cid := b[off : off+n]
		off += n
		return cid, true
	}
	var ok bool
	if h.dcid, ok = readCID(); !ok {
		return h, errShort
	}
	if h.scid, ok = readCID(); !ok {
		return h, errShort
	}
	if !supported(h.version) {
		return h, errNotInitial
	}
	if h.typ == "retry" {
		h.end = len(b)
		return h, nil
	}
	if h.typ == "initial" {
		n, l, err := readVarint(b[off:])
		if err != nil || uint64(len(b)-off-l) < n {
			return h, errShort
		}
		h.tokenLen = int(n)
		off += l + int(n)
	}
	length, l, err := readVarint(b[off:])
	if err != nil {
		return h, errShort
	}
	off += l
	if uint64(len(b)-off) < length {
		return h, errShort
	}
	h.pnOffset = off
	h.end = off + int(length)
	return h, nil
}

// decryptInitial removes header protection from the Initial packet pkt (b[:h.end]) and opens its
// payload. pkt is modified in place; callers pass a copy of the received bytes.
func decryptInitial(pkt []byte, h longHeader, k *initialKeys) (pn uint64, pnLen int, payload []byte, err error) {
	if h.pnOffset+4+16 > len(pkt) {
		return 0, 0, nil, errShort
	}
	var mask [16]byte
	k.hp.Encrypt(mask[:], pkt[h.pnOffset+4:h.pnOffset+20])
	pkt[0] ^= mask[0] & 0x0f
	pnLen = int(pkt[0]&0x03) + 1
	for i := 0; i < pnLen; i++ {
		pkt[h.pnOffset+i] ^= mask[1+i]
		pn = pn<<8 | uint64(pkt[h.pnOffset+i])
	}
	nonce := make([]byte, len(k.iv))
	copy(nonce, k.iv)
	for i := 0; i < 8; i++ {
		nonce[len(nonce)-1-i] ^= byte(pn >> (8 * i))
	}
	hdrEnd := h.pnOffset + pnLen
	payload, err = k.aead.Open(nil, nonce, pkt[hdrEnd:h.end], pkt[:hdrEnd])
	if err != nil {
		return 0, 0, nil, errDecrypt
	}
	return pn, pnLen, payload, nil
}

// readVarint reads a QUIC variable-length integer (RFC 9000, section 16).
func readVarint(b []byte) (uint64, int, error) {
	if len(b) == 0 {
		return 0, 0, errShort
	}
	n := 1 << (b[0] >> 6)
	if len(b) < n {
		return 0, 0, errShort
	}
	v := uint64(b[0] & 0x3f)
	for i := 1; i < n; i++ {
		v = v<<8 | uint64(b[i])
	}
	return v, n, nil
}

// Frame is one frame of a decrypted Initial packet, in order. Consecutive PADDING bytes are one
// entry.
type Frame struct {
	Type   string  `json:"type"`
	Offset *uint64 `json:"offset,omitempty"`
	// Length is the CRYPTO data length or the number of PADDING bytes.
	Length int `json:"length,omitempty"`
}

// frame is a frame as it is parsed.
type frame struct {
	typ    string
	length int    // of PADDING and CRYPTO
	offset uint64 // of CRYPTO
	data   []byte // of CRYPTO, not a copy
}

// maxCryptoOffset bounds the end of a CRYPTO frame in a client Initial. TLS handshake messages are
// at most 2^24 bytes, so a real ClientHello (even after a HelloRetryRequest) ends far below it; the
// bound also keeps every recorded offset below 2^53, which canonical JSON writes exactly.
const maxCryptoOffset = 1 << 32

// maxFrames bounds the frames of a packet. A browser that chops its ClientHello up (Chromium does)
// sends a few dozen.
const maxFrames = 256

var (
	errCryptoOffset = errors.New("quiccap: CRYPTO frame beyond any ClientHello")
	errFrames       = errors.New("quiccap: too many frames in a packet")
	errFrame        = errors.New("quiccap: unexpected frame in Initial packet")
)

// eachFrame calls do with the frames allowed in a client Initial packet. It stops at the first
// frame type that may not appear there, at CRYPTO frames past maxCryptoOffset, and after maxFrames.
//
// Anyone can make a packet that opens, with a forged address: its keys come from a public salt. So
// each turn takes the frame's type off p before it looks at the frame, whatever that is.
func eachFrame(p []byte, do func(frame)) error {
	for count := 0; len(p) > 0; count++ {
		if count == maxFrames {
			return errFrames
		}
		t, n, err := readVarint(p)
		if err != nil {
			return err
		}
		p = p[n:]
		switch t {
		case 0x00: // PADDING, whose type can take more than a byte too
			i := 0
			for i < len(p) && p[i] == 0 {
				i++
			}
			p = p[i:]
			do(frame{typ: "padding", length: n + i})
		case 0x01: // PING
			do(frame{typ: "ping"})
		case 0x02, 0x03: // ACK, ACK_ECN
			if p, err = skipAck(p, t == 0x03); err != nil {
				return err
			}
			do(frame{typ: "ack"})
		case 0x06: // CRYPTO
			off, l1, err := readVarint(p)
			if err != nil {
				return err
			}
			length, l2, err := readVarint(p[l1:])
			if err != nil || uint64(len(p)-l1-l2) < length {
				return errShort
			}
			if off > maxCryptoOffset-length {
				return errCryptoOffset
			}
			end := l1 + l2 + int(length)
			do(frame{typ: "crypto", length: int(length), offset: off, data: p[l1+l2 : end]})
			p = p[end:]
		case 0x1c: // CONNECTION_CLOSE
			do(frame{typ: "connection_close"})
			return nil
		default:
			return errFrame
		}
	}
	return nil
}

// parseFrames lists the frames of a client Initial packet (eachFrame).
func parseFrames(p []byte) ([]Frame, error) {
	var frames []Frame
	err := eachFrame(p, func(f frame) {
		out := Frame{Type: f.typ, Length: f.length}
		if f.typ == "crypto" {
			out.Offset = &f.offset
		}
		frames = append(frames, out)
	})
	return frames, err
}

func skipAck(p []byte, ecn bool) ([]byte, error) {
	// Largest Acknowledged, ACK Delay, ACK Range Count, First ACK Range.
	fields := 4
	var count uint64
	for i := 0; i < fields; i++ {
		v, n, err := readVarint(p)
		if err != nil {
			return nil, err
		}
		if i == 2 {
			count = v
		}
		p = p[n:]
	}
	for i := uint64(0); i < 2*count; i++ { // Gap and ACK Range Length per range
		_, n, err := readVarint(p)
		if err != nil {
			return nil, err
		}
		p = p[n:]
	}
	if ecn {
		for i := 0; i < 3; i++ {
			_, n, err := readVarint(p)
			if err != nil {
				return nil, err
			}
			p = p[n:]
		}
	}
	return p, nil
}
