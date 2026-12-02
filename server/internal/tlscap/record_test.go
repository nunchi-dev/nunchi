package tlscap_test

import (
	"bytes"
	"errors"
	"io"
	"testing"
	"testing/iotest"

	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

func chromeMessage() []byte {
	return tlstest.ChromeLike(0x0a0a, 0x1a1a, nil).Message()
}

func TestReadClientHelloSingleRecord(t *testing.T) {
	msg := chromeMessage()
	wire := tlstest.Records(msg, 0x0301)
	c, err := tlscap.ReadClientHello(bytes.NewReader(wire), 0)
	if err != nil {
		t.Fatalf("ReadClientHello: %v", err)
	}
	if !bytes.Equal(c.Message, msg) {
		t.Errorf("message differs from the encoded ClientHello")
	}
	if !bytes.Equal(c.Wire, wire) {
		t.Errorf("wire bytes differ: got %d bytes, want %d", len(c.Wire), len(wire))
	}
	if len(c.Records) != 1 || c.Records[0] != (tlscap.Record{Version: 0x0301, Length: len(msg)}) {
		t.Errorf("records = %+v", c.Records)
	}
	if c.RecordVersion() != 0x0301 {
		t.Errorf("RecordVersion = %#x", c.RecordVersion())
	}
}

// A ClientHello can span several records, and each record several TCP segments (post-quantum key
// shares push Chrome's ClientHello beyond one MSS). OneByteReader models the worst case.
func TestReadClientHelloFragmentedRecordsAndSegments(t *testing.T) {
	msg := chromeMessage()
	wire := tlstest.Records(msg, 0x0301, 3, 100) // first record shorter than the handshake header
	c, err := tlscap.ReadClientHello(iotest.OneByteReader(bytes.NewReader(wire)), 0)
	if err != nil {
		t.Fatalf("ReadClientHello: %v", err)
	}
	if !bytes.Equal(c.Message, msg) || !bytes.Equal(c.Wire, wire) {
		t.Fatalf("reassembly failed: message %d/%d bytes, wire %d/%d bytes", len(c.Message), len(msg), len(c.Wire), len(wire))
	}
	want := []tlscap.Record{{0x0301, 3}, {0x0301, 100}, {0x0301, len(msg) - 103}}
	if len(c.Records) != len(want) {
		t.Fatalf("records = %+v, want %+v", c.Records, want)
	}
	for i := range want {
		if c.Records[i] != want[i] {
			t.Errorf("record %d = %+v, want %+v", i, c.Records[i], want[i])
		}
	}
}

func TestReadClientHelloLeavesFollowingBytes(t *testing.T) {
	msg := chromeMessage()
	wire := tlstest.Records(msg, 0x0303)
	stream := bytes.NewReader(append(append([]byte(nil), wire...), "\x14\x03\x03\x00\x01\x01"...))
	if _, err := tlscap.ReadClientHello(stream, 0); err != nil {
		t.Fatalf("ReadClientHello: %v", err)
	}
	rest, _ := io.ReadAll(stream)
	if string(rest) != "\x14\x03\x03\x00\x01\x01" {
		t.Errorf("ReadClientHello consumed bytes after the ClientHello: rest = %q", rest)
	}
}

func TestReadClientHelloErrors(t *testing.T) {
	msg := chromeMessage()
	serverHello := append([]byte{2}, msg[1:]...)
	huge := []byte{0x16, 0x03, 0x01, 0x00, 0x04, 0x01, 0x01, 0x00, 0x00} // claims a 64 KiB body
	cases := []struct {
		name     string
		in       []byte
		max      int
		want     error
		wantWire int
	}{
		{"plain HTTP", []byte("GET / HTTP/1.1\r\nHost: x\r\n\r\n"), 0, tlscap.ErrNotTLS, 5},
		{"SSLv2 hello", []byte{0x80, 0x2e, 0x01, 0x03, 0x01, 0x00}, 0, tlscap.ErrNotTLS, 5},
		{"server hello", tlstest.Records(serverHello, 0x0301), 0, tlscap.ErrNotClientHello, -1},
		{"too large", huge, 0, tlscap.ErrTooLarge, len(huge)},
		{"over custom limit", tlstest.Records(msg, 0x0301), 64, tlscap.ErrTooLarge, -1},
		{"truncated record", tlstest.Records(msg, 0x0301)[:40], 0, io.ErrUnexpectedEOF, 40},
		{"truncated header", []byte{0x16, 0x03}, 0, io.ErrUnexpectedEOF, 2},
		{"empty", nil, 0, io.EOF, 0},
		{"zero-length record", []byte{0x16, 0x03, 0x01, 0x00, 0x00}, 0, nil, 5},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c, err := tlscap.ReadClientHello(bytes.NewReader(tc.in), tc.max)
			if err == nil {
				t.Fatalf("ReadClientHello succeeded, want an error")
			}
			if tc.want != nil && !errors.Is(err, tc.want) {
				t.Errorf("error = %v, want %v", err, tc.want)
			}
			if c == nil {
				t.Fatalf("capture is nil on error")
			}
			if tc.wantWire >= 0 && len(c.Wire) != tc.wantWire {
				t.Errorf("wire = %d bytes, want %d", len(c.Wire), tc.wantWire)
			}
			if !bytes.HasPrefix(tc.in, c.Wire) {
				t.Errorf("wire is not a prefix of the input")
			}
		})
	}
}
