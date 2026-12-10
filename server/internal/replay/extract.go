package replay

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

// Reference extractors used to cross-check stored network files against the captures they were
// taken from. They read only as much of a stream as the capture modules do; the fingerprints
// (JA3, JA4, Akamai, ...) belong to the capture modules (track W3).

const (
	recordHandshake   = 22
	handshakeClientHi = 1
	maxRecordLength   = 1<<14 + 2048
	maxClientHello    = 1 << 16
	// H2Preface is the HTTP/2 client connection preface (RFC 9113, section 3.4).
	H2Preface = "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"
)

// ErrNoClientHello means the stream does not start with a TLS handshake record.
var ErrNoClientHello = errors.New("stream does not start with a TLS ClientHello")

// ReadClientHello reads TLS records from r until it holds the whole first handshake message and
// returns that message (type, length and body; record headers removed) and the version field of
// the first record. A ClientHello may span several records and any number of TCP segments.
func ReadClientHello(r io.Reader) (message []byte, recordVersion uint16, err error) {
	var handshake []byte
	header := make([]byte, 5)
	for first := true; ; first = false {
		if _, err := io.ReadFull(r, header); err != nil {
			if first && (errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)) {
				return nil, 0, ErrNoClientHello
			}
			return nil, 0, fmt.Errorf("tls record header: %w", err)
		}
		if header[0] != recordHandshake {
			if first {
				return nil, 0, ErrNoClientHello
			}
			return nil, 0, fmt.Errorf("tls: record type %d inside the ClientHello", header[0])
		}
		if first {
			recordVersion = binary.BigEndian.Uint16(header[1:])
		}
		length := int(binary.BigEndian.Uint16(header[3:]))
		if length == 0 || length > maxRecordLength {
			return nil, 0, fmt.Errorf("tls: bad record length %d", length)
		}
		fragment := make([]byte, length)
		if _, err := io.ReadFull(r, fragment); err != nil {
			return nil, 0, fmt.Errorf("tls record: %w", err)
		}
		handshake = append(handshake, fragment...)
		if len(handshake) >= 4 {
			if handshake[0] != handshakeClientHi {
				return nil, 0, ErrNoClientHello
			}
			total := 4 + (int(handshake[1])<<16 | int(handshake[2])<<8 | int(handshake[3]))
			if total > maxClientHello {
				return nil, 0, fmt.Errorf("tls: ClientHello of %d bytes", total)
			}
			if len(handshake) >= total {
				return handshake[:total], recordVersion, nil
			}
		}
	}
}

// ClientHelloFromStream is ReadClientHello over a reassembled byte stream.
func ClientHelloFromStream(stream []byte) ([]byte, uint16, error) {
	return ReadClientHello(bytes.NewReader(stream))
}

var httpMethods = [][]byte{
	[]byte("GET "), []byte("POST "), []byte("PUT "), []byte("HEAD "), []byte("DELETE "),
	[]byte("OPTIONS "), []byte("PATCH "), []byte("CONNECT "), []byte("TRACE "),
}

// RequestHead returns the first HTTP/1.x request head (request line and header fields, through
// the empty line) of a cleartext stream.
func RequestHead(stream []byte) ([]byte, bool) {
	known := false
	for _, method := range httpMethods {
		if bytes.HasPrefix(stream, method) {
			known = true
			break
		}
	}
	if !known {
		return nil, false
	}
	end := bytes.Index(stream, []byte("\r\n\r\n"))
	if end < 0 {
		return nil, false
	}
	head := stream[:end+4]
	if line, _, err := bufio.NewReader(bytes.NewReader(head)).ReadLine(); err != nil ||
		!bytes.Contains(line, []byte(" HTTP/1.")) {
		return nil, false
	}
	return head, true
}

// HasH2Preface reports whether a cleartext stream starts with the HTTP/2 client preface.
func HasH2Preface(stream []byte) bool {
	return bytes.HasPrefix(stream, []byte(H2Preface))
}
