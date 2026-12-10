package tlscap_test

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

// framingSeeds are record streams around one ClientHello, including the framings that crypto/tls
// accepts and that a browser never sends: unusual record versions, warning alerts before and
// between the fragments, one-byte and alternating records, and one-byte records after 16 warning
// alerts each, a stream longer than the bound on Capture.Wire at the limit FuzzReadClientHello
// uses.
func framingSeeds() [][]byte {
	msg := chromeMessage()
	warning := tlstest.Alert(0x0301, 1, 90)
	return [][]byte{
		tlstest.Records(msg, 0x0301),
		tlstest.Records(msg, 0x0301, 3, 50),
		[]byte("GET / HTTP/1.1\r\n\r\n"),
		{0x16, 0x03, 0x01, 0x00, 0x04, 0x01, 0x00, 0x00, 0x00},
		tlstest.Records(msg, 0x0000, 100),
		concat(warning, tlstest.Records(msg, 0x0303)),
		concat(tlstest.Records(msg[:5], 0x0301), bytes.Repeat(warning, 16), tlstest.Records(msg[5:], 0x0200)),
		concat(bytes.Repeat(warning, 17), tlstest.Records(msg, 0x0301)),
		concat(tlstest.Alert(0x0301, 2, 40), tlstest.Records(msg, 0x0301)),
		tlstest.Records(msg, 0x0301, pattern(len(msg), 1)...),
		tlstest.Records(msg, 0x0301, pattern(len(msg), 1, 2)...),
		alertsBeforeEachByte(msg),
	}
}

func FuzzReadClientHello(f *testing.F) {
	for _, seed := range framingSeeds() {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, in []byte) {
		const maxLen = 4096
		r := bytes.NewReader(in)
		c, err := tlscap.ReadClientHello(r, maxLen)
		if c == nil {
			t.Fatal("nil capture")
		}
		consumed := in[:len(in)-r.Len()]
		if want := replayOf(consumed); !bytes.Equal(c.Wire, want) {
			t.Fatalf("wire holds %d bytes, want %d: the %d consumed without the skipped alerts", len(c.Wire), len(want), len(consumed))
		}
		checkLayout(t, c, consumed, err == nil)
		if len(c.Wire) > tlscap.MaxWire(maxLen) {
			t.Fatalf("wire holds %d bytes, more than the bound %d", len(c.Wire), tlscap.MaxWire(maxLen))
		}
		if layout, err := json.Marshal(c.Records); err != nil || len(layout) > 80*tlscap.MaxRecordEntries {
			t.Fatalf("layout JSON of %d bytes, error %v", len(layout), err)
		}
		if err != nil {
			return
		}
		if len(c.Message) > 4+maxLen || len(c.Records) == 0 {
			t.Fatalf("message %d bytes, %d records", len(c.Message), len(c.Records))
		}
		// The handshake records reassemble to the message, and the last one is needed for it.
		records := splitRecords(c.Wire)
		var handshake []byte
		for _, r := range records {
			if r.contentType == 0x16 {
				handshake = append(handshake, r.payload...)
			}
		}
		last := records[len(records)-1]
		if !bytes.HasPrefix(handshake, c.Message) || last.contentType != 0x16 || len(handshake)-len(last.payload) >= len(c.Message) {
			t.Fatalf("the records in the wire do not end with the message")
		}
		if ch, err := tlscap.ParseClientHello(c.Message); err == nil {
			if _, err := json.Marshal(ch.Raw(c.RecordVersion())); err != nil {
				t.Fatalf("raw view does not encode: %v", err)
			}
		}
	})
}

// FuzzCaptureWhatCryptoTLSAccepts checks that every byte stream that crypto/tls's server reads as
// a ClientHello is captured and decoded by tlscap with the default limit, and that crypto/tls
// treats Peek's replay of a stream, which leaves out skipped warning alerts, as it treats the
// stream itself.
func FuzzCaptureWhatCryptoTLSAccepts(f *testing.F) {
	for _, seed := range framingSeeds() {
		f.Add(seed)
	}
	f.Add(tlstest.Records(tlstest.Hello{
		Version:      0x0303,
		SessionID:    make([]byte, 40),
		CipherSuites: []uint16{0x1301},
		Extensions:   []tlstest.Ext{tlstest.Versions(0x0304)},
	}.Message(), 0x0301))
	f.Fuzz(func(t *testing.T, in []byte) {
		accepts := cryptoTLSAccepts(in)
		_, replay, _ := tlscap.Peek(scriptedConn{bytes.NewReader(in)}, 0)
		if replayed := cryptoTLSReadsHello(replay); replayed != accepts {
			t.Fatalf("crypto/tls accepts the stream: %v, its replay: %v", accepts, replayed)
		}
		if !accepts {
			return
		}
		if err := captureError(in); err != nil {
			t.Fatalf("crypto/tls accepts the ClientHello, tlscap does not: %v", err)
		}
	})
}

func FuzzParseClientHello(f *testing.F) {
	f.Add(chromeMessage())
	f.Add(tlstest.Hello{Version: 0x0301, CipherSuites: []uint16{0x002f}, NoExtensions: true}.Message())
	f.Add(tlstest.Hello{Version: 0x0303, CipherSuites: []uint16{0x1301}, Extensions: []tlstest.Ext{
		tlstest.Raw(0xfe0d, 0, 0, 1, 0, 1, 7, 0, 0, 0, 0),
		tlstest.Raw(0x0029, 0, 0, 0, 0),
	}}.Message())
	f.Add(tlstest.Hello{Version: 0x0303, SessionID: make([]byte, 40), CipherSuites: []uint16{0x1301}}.Message())
	f.Fuzz(func(t *testing.T, msg []byte) {
		ch, err := tlscap.ParseClientHello(msg)
		if err != nil {
			// A message that frames itself (type 1 and a matching length) must be one that
			// crypto/tls refuses as well.
			if len(msg) >= 4 && msg[0] == 1 && int(msg[1])<<16|int(msg[2])<<8|int(msg[3]) == len(msg)-4 &&
				cryptoTLSAccepts(tlstest.Records(msg, 0x0301, 16384, 16384, 16384, 16384)) {
				t.Fatalf("crypto/tls accepts a ClientHello that ParseClientHello rejects: %v", err)
			}
			return
		}
		var total int
		for _, e := range ch.Extensions {
			total += 4 + len(e.Data)
		}
		if total > len(msg) {
			t.Fatalf("extensions (%d bytes) exceed the message (%d bytes)", total, len(msg))
		}
		if ch.SessionIDTooLong != (len(ch.SessionID) > 32) {
			t.Fatalf("session id of %d bytes flagged %v", len(ch.SessionID), ch.SessionIDTooLong)
		}
		raw := ch.Raw(0)
		if len(raw.Extensions) != len(ch.Extensions) || len(raw.KeyShareGroups) != len(ch.KeyShares) {
			t.Fatalf("raw view disagrees with the parsed message")
		}
		if _, err := json.Marshal(raw); err != nil {
			t.Fatalf("raw view does not encode: %v", err)
		}
	})
}
