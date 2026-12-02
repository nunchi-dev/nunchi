package tlscap

import (
	"errors"
	"fmt"
	"io"
)

const (
	recordTypeHandshake      = 0x16
	handshakeTypeClientHello = 0x01
	recordHeaderLen          = 5
	handshakeHeaderLen       = 4
	// maxRecordPayload is the largest TLSCiphertext fragment (RFC 8446, section 5.2).
	maxRecordPayload = 1<<14 + 256
)

// DefaultMaxClientHello bounds the ClientHello message that ReadClientHello buffers. TLS allows
// 2^24-1 bytes; real clients send well under 16 KiB even with post-quantum key shares.
const DefaultMaxClientHello = 64 << 10

var (
	// ErrNotTLS reports that the first bytes are not a TLS handshake record. Capture.Wire still
	// holds what was read, so the bytes can be replayed to the next consumer.
	ErrNotTLS = errors.New("tlscap: not a TLS handshake record")
	// ErrNotClientHello reports a handshake record whose first message is not a ClientHello.
	ErrNotClientHello = errors.New("tlscap: first handshake message is not a ClientHello")
	// ErrTooLarge reports a ClientHello above the configured size limit.
	ErrTooLarge = errors.New("tlscap: ClientHello exceeds the size limit")
)

// Record describes one TLS record that carried part of the ClientHello.
type Record struct {
	// Version is the legacy record-layer version (0x0301 for most clients).
	Version uint16 `json:"version"`
	// Length is the record payload length in bytes.
	Length int `json:"length"`
}

// Capture is one ClientHello exactly as it arrived.
type Capture struct {
	// Wire holds every byte consumed from the connection, record headers included. Peek replays it
	// to crypto/tls; on error it holds the bytes read before the error.
	Wire []byte
	// Message is the ClientHello handshake message (type, 24-bit length and body) with the records
	// reassembled. This is the content of network/tls-clienthello.bin in an evidence bundle.
	Message []byte
	// Records lists the records that carried the message, in order.
	Records []Record
}

// RecordVersion is the record-layer version of the first record, or 0 when none was read.
func (c *Capture) RecordVersion() uint16 {
	if len(c.Records) == 0 {
		return 0
	}
	return c.Records[0].Version
}

// ReadClientHello reads TLS records from r until it holds a complete ClientHello handshake
// message of at most maxLen bytes (DefaultMaxClientHello when maxLen <= 0). It reads exactly the
// records it needs and never more, so the rest of the stream is left for the TLS stack. The
// returned Capture is never nil.
func ReadClientHello(r io.Reader, maxLen int) (*Capture, error) {
	if maxLen <= 0 {
		maxLen = DefaultMaxClientHello
	}
	c := &Capture{}
	var handshake []byte
	want := -1 // total message length (header included) once known
	for {
		var hdr [recordHeaderLen]byte
		n, err := io.ReadFull(r, hdr[:])
		c.Wire = append(c.Wire, hdr[:n]...)
		if err != nil {
			if errors.Is(err, io.EOF) && len(c.Wire) > 0 {
				err = io.ErrUnexpectedEOF
			}
			return c, err
		}
		if hdr[0] != recordTypeHandshake || hdr[1] != 3 {
			if len(c.Records) == 0 {
				return c, ErrNotTLS
			}
			return c, fmt.Errorf("tlscap: record type %#02x inside the ClientHello: %w", hdr[0], ErrNotTLS)
		}
		length := int(hdr[3])<<8 | int(hdr[4])
		if length == 0 || length > maxRecordPayload {
			return c, fmt.Errorf("tlscap: invalid record length %d", length)
		}
		if len(handshake)+length > maxLen+maxRecordPayload {
			return c, ErrTooLarge
		}
		start := len(c.Wire)
		c.Wire = append(c.Wire, make([]byte, length)...)
		n, err = io.ReadFull(r, c.Wire[start:])
		c.Wire = c.Wire[:start+n]
		if err != nil {
			if errors.Is(err, io.EOF) {
				err = io.ErrUnexpectedEOF
			}
			return c, err
		}
		c.Records = append(c.Records, Record{Version: uint16(hdr[1])<<8 | uint16(hdr[2]), Length: length})
		handshake = append(handshake, c.Wire[start:]...)

		if want < 0 && len(handshake) >= handshakeHeaderLen {
			if handshake[0] != handshakeTypeClientHello {
				return c, ErrNotClientHello
			}
			want = handshakeHeaderLen + (int(handshake[1])<<16 | int(handshake[2])<<8 | int(handshake[3]))
			if want > maxLen {
				return c, ErrTooLarge
			}
		}
		if want >= 0 && len(handshake) >= want {
			c.Message = append([]byte(nil), handshake[:want]...)
			return c, nil
		}
	}
}
