package tlscap

import (
	"errors"
	"fmt"
	"io"
)

const (
	recordTypeAlert          = 0x15
	recordTypeHandshake      = 0x16
	handshakeTypeClientHello = 0x01
	recordHeaderLen          = 5
	handshakeHeaderLen       = 4
	// maxRecordPayload is the largest TLSCiphertext fragment (RFC 8446, section 5.2). crypto/tls
	// refuses a plaintext record above 2^14 bytes, so this is slightly more lenient.
	maxRecordPayload = 1<<14 + 256
	// recordVersionLimit is the lowest record-layer version that crypto/tls's server refuses
	// before it has negotiated a version, as such a record is unlikely to be TLS.
	recordVersionLimit = 0x1000
	// maxUselessRecords is crypto/tls's limit on consecutive records that do not advance the
	// handshake. Before the ClientHello is complete, these can only be warning alerts.
	maxUselessRecords = 16
	alertRecordLen    = 2
	alertLevelWarning = 1
	alertLevelFatal   = 2
	alertCloseNotify  = 0
)

// DefaultMaxClientHello is the largest ClientHello body (the message without its 4-byte header)
// that ReadClientHello buffers by default. It is crypto/tls's limit on a handshake message, so
// every ClientHello that crypto/tls accepts fits. TLS allows 2^24-1 bytes; real clients send well
// under 16 KiB even with post-quantum key shares.
const DefaultMaxClientHello = 64 << 10

// MaxRecordEntries bounds the number of entries in Capture.Records, so that the record layout
// stays small however the client frames its ClientHello. It exceeds the 16 warning alerts that
// may precede the first handshake record, so that record is always described.
const MaxRecordEntries = 64

var (
	// ErrNotTLS reports that the first bytes are not a TLS record that crypto/tls's server would
	// read as the start of a handshake: a handshake or alert record with a record-layer version
	// below 0x1000. Plain HTTP and SSLv2 hellos end here. Capture.Wire still holds what was read,
	// so the bytes can be replayed to the next consumer. A later record that fails the same test
	// before the ClientHello is complete is reported with an error that wraps ErrNotTLS.
	ErrNotTLS = errors.New("tlscap: not a TLS handshake record")
	// ErrNotClientHello reports a handshake record whose first message is not a ClientHello.
	ErrNotClientHello = errors.New("tlscap: first handshake message is not a ClientHello")
	// ErrTooLarge reports a ClientHello whose body exceeds the size limit, or whose records,
	// with the warning alerts before and between them, take more bytes than Capture.Wire may
	// hold for that limit.
	ErrTooLarge = errors.New("tlscap: ClientHello exceeds the size limit")
	// ErrAlert reports an alert record on which crypto/tls's server ends the handshake before the
	// ClientHello is complete: a fatal alert, close_notify, an alert record that is not two bytes
	// long, or more than 16 warning alerts in a row. Fewer warning alerts are skipped, as
	// crypto/tls skips them, and described in Capture.Records.
	ErrAlert = errors.New("tlscap: alert before the ClientHello")
)

// Record describes a run of consecutive TLS records read before the ClientHello was complete:
// the handshake records that carried it and the warning alerts skipped before or between them.
// Records with the same content type, version and length share one entry, so a ClientHello sent
// as many equal records takes a single entry.
type Record struct {
	// ContentType is zero for handshake records, so that the usual layout keeps the JSON shape
	// {"version":..,"length":..}, and the record content type otherwise: 21 for an alert.
	ContentType uint8 `json:"contentType,omitempty"`
	// Version is the legacy record-layer version (0x0301 for most clients). Before it has
	// negotiated a version, crypto/tls accepts any version below 0x1000, and the records of one
	// ClientHello need not agree.
	Version uint16 `json:"version"`
	// Length is the payload length of each record in the run, in bytes.
	Length int `json:"length"`
	// Count is the number of records in the run when there are several; zero means one record.
	Count int `json:"count,omitempty"`
}

// Capture is one ClientHello exactly as it arrived.
type Capture struct {
	// Wire holds every byte consumed from the connection, record headers and skipped alerts
	// included. Peek replays it to crypto/tls; on error it holds the bytes read before the error.
	// It never holds more than the largest message (a body of maxLen bytes) takes as one-byte
	// records, plus 16 warning alerts and one record of the largest size: 6 bytes per byte of
	// the limit plus 16,781, or 409,997 bytes at the default limit. ReadClientHello fails with
	// ErrTooLarge before it would read more. crypto/tls accepts more, 16 warning alerts (7 bytes
	// each) before every handshake record, as it drops each alert once read; keeping them all for
	// the replay would cost up to 118 bytes per message byte. Peek replays what was read either
	// way.
	Wire []byte
	// Message is the ClientHello handshake message (type, 24-bit length and body) with the records
	// reassembled. This is the content of network/tls-clienthello.bin in an evidence bundle.
	Message []byte
	// Records describes, in order, the records that were read in full: the handshake records that
	// carried the message and the alerts before or between them. It holds at most MaxRecordEntries
	// entries.
	Records []Record
	// RecordsOmitted counts the records read after Records was full. Records then describes only
	// the first records; nothing that follows is merged into its last entry. It stays zero unless
	// the framing needs more than MaxRecordEntries entries, which no common client's does. Store
	// it next to Records (as "recordsOmitted", for example) so that a truncated layout can be told
	// from a complete one.
	RecordsOmitted int
}

// RecordVersion is the record-layer version of the first handshake record, or 0 when none was
// read. Alerts sent before the ClientHello do not count.
func (c *Capture) RecordVersion() uint16 {
	for _, r := range c.Records {
		if r.ContentType == 0 {
			return r.Version
		}
	}
	return 0
}

// maxWire is the most bytes ReadClientHello reads for a message body of at most maxLen bytes:
// what the message takes as one-byte records (6 bytes per message byte), 16 warning alerts, and
// one record of the largest size. A first handshake record of any size is therefore read in
// full, so a message above maxLen is reported as such however small maxLen is.
func maxWire(maxLen int) int {
	maxLen = min(maxLen, 1<<24-1) // a handshake body has a 24-bit length: no larger limit applies
	return (recordHeaderLen+1)*(handshakeHeaderLen+maxLen) +
		maxUselessRecords*(recordHeaderLen+alertRecordLen) +
		recordHeaderLen + maxRecordPayload
}

// read appends n bytes from r to Wire and returns them. It reads nothing and fails with
// ErrTooLarge when Wire would grow beyond limit. On error, Wire keeps the bytes that were read.
// Reading straight into Wire also avoids a per-record header buffer, which would escape to the
// heap through the io.Reader call.
func (c *Capture) read(r io.Reader, n, limit int) ([]byte, error) {
	if len(c.Wire)+n > limit {
		return nil, fmt.Errorf("%w: its records take more than %d bytes", ErrTooLarge, limit)
	}
	start := len(c.Wire)
	c.Wire = append(c.Wire, make([]byte, n)...)
	m, err := io.ReadFull(r, c.Wire[start:])
	c.Wire = c.Wire[:start+m]
	return c.Wire[start:], err
}

// describe adds one record to the layout: a record equal to the last entry extends that entry,
// any other record takes a new entry while there is room, and the rest are only counted.
func (c *Capture) describe(contentType uint8, version uint16, length int) {
	rec := Record{Version: version, Length: length}
	if contentType != recordTypeHandshake {
		rec.ContentType = contentType
	}
	n := len(c.Records)
	switch {
	case c.RecordsOmitted > 0:
		c.RecordsOmitted++ // keep Records a description of a prefix of the records read
	case n > 0 && c.Records[n-1].ContentType == rec.ContentType &&
		c.Records[n-1].Version == rec.Version && c.Records[n-1].Length == rec.Length:
		c.Records[n-1].Count = max(c.Records[n-1].Count, 1) + 1
	case n < MaxRecordEntries:
		c.Records = append(c.Records, rec)
	default:
		c.RecordsOmitted++
	}
}

// ReadClientHello reads TLS records from r until it holds a complete ClientHello handshake
// message whose body is at most maxLen bytes (DefaultMaxClientHello when maxLen <= 0). It accepts
// the framing that crypto/tls's server accepts before it has negotiated a version: handshake
// records of any record-layer version below 0x1000 and of any length from one byte, and up to 16
// warning alerts in a row before or between them, which are skipped. The one exception is the
// bound on the bytes it keeps (see Capture.Wire): a stream that reaches it, with warning alerts
// before many short records, fails with ErrTooLarge. It reads exactly the records it needs and
// never more, so the rest of the stream is left for the TLS stack. The returned Capture is never
// nil.
func ReadClientHello(r io.Reader, maxLen int) (*Capture, error) {
	if maxLen <= 0 {
		maxLen = DefaultMaxClientHello
	}
	limit := maxWire(maxLen)
	c := &Capture{}
	var handshake []byte
	want := -1    // total message length (header included) once known
	warnings := 0 // warning alerts since the last handshake record
	for {
		hdr, err := c.read(r, recordHeaderLen, limit)
		if err != nil {
			if errors.Is(err, io.EOF) && len(c.Wire) > 0 {
				err = io.ErrUnexpectedEOF
			}
			return c, err
		}
		typ := hdr[0]
		version := uint16(hdr[1])<<8 | uint16(hdr[2])
		length := int(hdr[3])<<8 | int(hdr[4])
		if (typ != recordTypeHandshake && typ != recordTypeAlert) || version >= recordVersionLimit {
			if len(c.Records) == 0 {
				return c, ErrNotTLS
			}
			return c, fmt.Errorf("tlscap: record type %#02x, version %#04x, before the end of the ClientHello: %w", typ, version, ErrNotTLS)
		}
		if typ == recordTypeAlert && length != alertRecordLen {
			return c, fmt.Errorf("%w: alert record of %d bytes", ErrAlert, length)
		}
		if length == 0 || length > maxRecordPayload {
			return c, fmt.Errorf("tlscap: invalid record length %d", length)
		}
		payload, err := c.read(r, length, limit)
		if err != nil {
			if errors.Is(err, io.EOF) {
				err = io.ErrUnexpectedEOF
			}
			return c, err
		}
		c.describe(typ, version, length)

		if typ == recordTypeAlert {
			// The checks and their order are those of crypto/tls's readRecordOrCCS.
			level, description := payload[0], payload[1]
			switch {
			case description == alertCloseNotify:
				return c, fmt.Errorf("%w: close_notify", ErrAlert)
			case level == alertLevelFatal:
				return c, fmt.Errorf("%w: fatal alert %d", ErrAlert, description)
			case level != alertLevelWarning:
				return c, fmt.Errorf("%w: alert level %d", ErrAlert, level)
			}
			warnings++
			if warnings > maxUselessRecords {
				return c, fmt.Errorf("%w: more than %d warning alerts in a row", ErrAlert, maxUselessRecords)
			}
			continue
		}
		warnings = 0
		handshake = append(handshake, payload...)

		if want < 0 && len(handshake) >= handshakeHeaderLen {
			if handshake[0] != handshakeTypeClientHello {
				return c, ErrNotClientHello
			}
			// Like crypto/tls's maxHandshake, the limit applies to the body.
			body := int(handshake[1])<<16 | int(handshake[2])<<8 | int(handshake[3])
			if body > maxLen {
				return c, ErrTooLarge
			}
			// The handshake buffer grows with the records received, not ahead of them on the
			// length that the client claims.
			want = handshakeHeaderLen + body
		}
		if want >= 0 && len(handshake) >= want {
			c.Message = append([]byte(nil), handshake[:want]...)
			return c, nil
		}
	}
}
