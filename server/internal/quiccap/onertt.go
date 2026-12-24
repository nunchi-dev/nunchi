package quiccap

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"hash"

	"golang.org/x/crypto/chacha20"
	"golang.org/x/crypto/chacha20poly1305"
)

// The client's 1-RTT packets are protected with keys derived from its application traffic secret
// (RFC 9001, section 5.1), which crypto/tls hands to the server's key log. They are read here for
// one thing only, the start of the client's HTTP/3 control stream (settings.go), and nothing else
// of them is kept.

var (
	errShortHeader = errors.New("quiccap: not a short-header packet")
	errKeyPhase    = errors.New("quiccap: 1-RTT packet after a key update")
	errSuite       = errors.New("quiccap: unknown cipher suite")
)

// shortKeys protects the client's 1-RTT packets of one connection, in the first key phase.
type shortKeys struct {
	aead cipher.AEAD
	iv   []byte
	// mask returns the header protection mask of a 16-byte sample (RFC 9001, section 5.4).
	mask func(sample []byte) [5]byte
}

// suiteKeys lists the cipher suites of TLS 1.3 with the hash and key length of each.
var suiteKeys = map[uint16]struct {
	hash   func() hash.Hash
	keyLen int
}{
	tls.TLS_AES_128_GCM_SHA256:       {sha256.New, 16},
	tls.TLS_AES_256_GCM_SHA384:       {sha512.New384, 32},
	tls.TLS_CHACHA20_POLY1305_SHA256: {sha256.New, 32},
}

// suitesFor returns the cipher suites whose secrets are as long as secret: the key log does not say
// which one a connection uses, so each is tried on its first packet.
func suitesFor(secret []byte) []uint16 {
	switch len(secret) {
	case sha256.Size:
		return []uint16{tls.TLS_AES_128_GCM_SHA256, tls.TLS_CHACHA20_POLY1305_SHA256}
	case sha512.Size384:
		return []uint16{tls.TLS_AES_256_GCM_SHA384}
	}
	return nil
}

// newShortKeys derives the packet protection keys of a client application traffic secret.
func newShortKeys(version uint32, suite uint16, secret []byte) (*shortKeys, error) {
	s, ok := suiteKeys[suite]
	if !ok {
		return nil, errSuite
	}
	prefix := "quic "
	if version == Version2 {
		prefix = "quicv2 "
	}
	key, err := expandLabelHash(s.hash, secret, prefix+"key", s.keyLen)
	if err != nil {
		return nil, err
	}
	iv, err := expandLabelHash(s.hash, secret, prefix+"iv", 12)
	if err != nil {
		return nil, err
	}
	hpKey, err := expandLabelHash(s.hash, secret, prefix+"hp", s.keyLen)
	if err != nil {
		return nil, err
	}
	k := &shortKeys{iv: iv}
	if suite == tls.TLS_CHACHA20_POLY1305_SHA256 {
		if k.aead, err = chacha20poly1305.New(key); err != nil {
			return nil, err
		}
		k.mask = func(sample []byte) (m [5]byte) {
			c, err := chacha20.NewUnauthenticatedCipher(hpKey, sample[4:16])
			if err != nil {
				return m
			}
			c.SetCounter(binary.LittleEndian.Uint32(sample[:4]))
			c.XORKeyStream(m[:], m[:])
			return m
		}
		return k, nil
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	if k.aead, err = cipher.NewGCM(block); err != nil {
		return nil, err
	}
	hp, err := aes.NewCipher(hpKey)
	if err != nil {
		return nil, err
	}
	k.mask = func(sample []byte) (m [5]byte) {
		var out [16]byte
		hp.Encrypt(out[:], sample)
		copy(m[:], out[:])
		return m
	}
	return k, nil
}

// expandLabelHash is HKDF-Expand-Label from TLS 1.3 (RFC 8446, section 7.1) with an empty context.
func expandLabelHash(h func() hash.Hash, secret []byte, label string, length int) ([]byte, error) {
	full := "tls13 " + label
	info := make([]byte, 0, 4+len(full))
	info = binary.BigEndian.AppendUint16(info, uint16(length))
	info = append(info, byte(len(full)))
	info = append(info, full...)
	info = append(info, 0)
	return hkdf.Expand(h, secret, string(info), length)
}

// decryptShort removes header protection from the 1-RTT packet pkt, which takes the rest of its
// datagram, and opens its payload. cidLen is the length of the server's connection IDs, and
// largest the largest packet number opened so far (-1 for none), from which the full packet
// number is worked out. pkt is modified in place; callers pass a copy of the received bytes.
func decryptShort(pkt []byte, cidLen int, largest int64, k *shortKeys) (pn uint64, payload []byte, err error) {
	if len(pkt) == 0 || pkt[0]&0x80 != 0 {
		return 0, nil, errShortHeader
	}
	pnOffset := 1 + cidLen
	if pnOffset+4+16 > len(pkt) {
		return 0, nil, errShort
	}
	mask := k.mask(pkt[pnOffset+4 : pnOffset+20])
	first := pkt[0] ^ mask[0]&0x1f
	pnLen := int(first&0x03) + 1
	var truncated uint64
	for i := range pnLen {
		truncated = truncated<<8 | uint64(pkt[pnOffset+i]^mask[1+i])
	}
	if first&0x04 != 0 { // the key phase bit: these are not the keys of that phase
		return 0, nil, errKeyPhase
	}
	pkt[0] = first
	for i := range pnLen {
		pkt[pnOffset+i] ^= mask[1+i]
	}
	pn = decodePacketNumber(largest, truncated, pnLen)
	nonce := make([]byte, len(k.iv))
	copy(nonce, k.iv)
	for i := range 8 {
		nonce[len(nonce)-1-i] ^= byte(pn >> (8 * i))
	}
	hdrEnd := pnOffset + pnLen
	payload, err = k.aead.Open(nil, nonce, pkt[hdrEnd:], pkt[:hdrEnd])
	if err != nil {
		return 0, nil, errDecrypt
	}
	return pn, payload, nil
}

// decodePacketNumber works out a full packet number from its truncated form and the largest one
// opened so far (RFC 9000, appendix A.3).
func decodePacketNumber(largest int64, truncated uint64, pnLen int) uint64 {
	expected := uint64(largest + 1)
	win := uint64(1) << (8 * pnLen)
	hwin, mask := win/2, win-1
	candidate := expected&^mask | truncated
	switch {
	case candidate+hwin <= expected && candidate < 1<<62-win:
		return candidate + win
	case candidate > expected+hwin && candidate >= win:
		return candidate - win
	}
	return candidate
}

// streamFrame is the part of a STREAM frame that settings.go looks at.
type streamFrame struct {
	id, offset uint64
	data       []byte // not a copy
}

// maxStreamOffset bounds the offsets looked at: only the start of a stream is read.
const maxStreamOffset = 1 << 32

// eachStreamFrame calls do with the STREAM frames of a decrypted 1-RTT packet. It skips the other
// frames that a client sends, and stops at one it does not know, whose length it cannot tell, and
// after maxFrames.
func eachStreamFrame(p []byte, do func(streamFrame)) error {
	// skip takes n varints off p; then, if data, a varint length and that many bytes.
	skip := func(n int, data bool) error {
		for range n {
			_, l, err := readVarint(p)
			if err != nil {
				return err
			}
			p = p[l:]
		}
		if data {
			length, l, err := readVarint(p)
			if err != nil || uint64(len(p)-l) < length {
				return errShort
			}
			p = p[l+int(length):]
		}
		return nil
	}
	for count := 0; len(p) > 0; count++ {
		if count == maxFrames {
			return errFrames
		}
		t, n, err := readVarint(p)
		if err != nil {
			return err
		}
		p = p[n:]
		switch {
		case t == 0x00: // PADDING: a run of it counts as one frame, as in eachFrame
			for len(p) > 0 && p[0] == 0 {
				p = p[1:]
			}
		case t == 0x01, t == 0x1e, t == 0x1f: // PING, HANDSHAKE_DONE, IMMEDIATE_ACK
		case t == 0x02, t == 0x03: // ACK, ACK_ECN
			if p, err = skipAck(p, t == 0x03); err != nil {
				return err
			}
		case t == 0x04: // RESET_STREAM: stream, error code, final size
			err = skip(3, false)
		case t == 0x05, t == 0x11, t == 0x15: // STOP_SENDING, MAX_STREAM_DATA, STREAM_DATA_BLOCKED
			err = skip(2, false)
		case t == 0x06: // CRYPTO: offset, then data
			err = skip(1, true)
		case t == 0x07: // NEW_TOKEN
			err = skip(0, true)
		case t >= 0x10 && t <= 0x14, t == 0x16, t == 0x17, t == 0x19:
			// MAX_DATA, MAX_STREAMS (two), DATA_BLOCKED, STREAMS_BLOCKED (two), RETIRE_CONNECTION_ID
			err = skip(1, false)
		case t == 0x18: // NEW_CONNECTION_ID: sequence, retire prior to, a connection ID, a 16-byte token
			if err = skip(2, false); err == nil {
				if len(p) < 1 || len(p) < 1+int(p[0])+16 {
					return errShort
				}
				p = p[1+int(p[0])+16:]
			}
		case t == 0x1a, t == 0x1b: // PATH_CHALLENGE, PATH_RESPONSE
			if len(p) < 8 {
				return errShort
			}
			p = p[8:]
		case t == 0x1c: // CONNECTION_CLOSE: error code, frame type, reason
			err = skip(2, true)
		case t == 0x1d: // CONNECTION_CLOSE of the application: error code, reason
			err = skip(1, true)
		case t == 0x30: // DATAGRAM to the end of the packet
			return nil
		case t == 0x31: // DATAGRAM with a length
			err = skip(0, true)
		case t == 0xaf: // ACK_FREQUENCY: sequence, threshold, maximum delay, reordering threshold
			err = skip(4, false)
		case t >= 0x08 && t <= 0x0f: // STREAM
			var f streamFrame
			id, l, err := readVarint(p)
			if err != nil {
				return err
			}
			f.id, p = id, p[l:]
			if t&0x04 != 0 {
				if f.offset, l, err = readVarint(p); err != nil {
					return err
				}
				p = p[l:]
			}
			length := uint64(len(p))
			if t&0x02 != 0 {
				if length, l, err = readVarint(p); err != nil || uint64(len(p)-l) < length {
					return errShort
				}
				p = p[l:]
			}
			f.data, p = p[:length], p[length:]
			if f.offset < maxStreamOffset {
				do(f)
			}
		default:
			return errFrame
		}
		if err != nil {
			return err
		}
	}
	return nil
}
