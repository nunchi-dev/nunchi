package tlscap_test

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

func FuzzReadClientHello(f *testing.F) {
	msg := chromeMessage()
	f.Add(tlstest.Records(msg, 0x0301))
	f.Add(tlstest.Records(msg, 0x0301, 3, 50))
	f.Add([]byte("GET / HTTP/1.1\r\n\r\n"))
	f.Add([]byte{0x16, 0x03, 0x01, 0x00, 0x04, 0x01, 0x00, 0x00, 0x00})
	f.Fuzz(func(t *testing.T, in []byte) {
		c, err := tlscap.ReadClientHello(bytes.NewReader(in), 4096)
		if c == nil {
			t.Fatal("nil capture")
		}
		if !bytes.HasPrefix(in, c.Wire) {
			t.Fatal("wire is not a prefix of the input")
		}
		if err != nil {
			return
		}
		if len(c.Message) > 4096 || len(c.Records) == 0 {
			t.Fatalf("message %d bytes, %d records", len(c.Message), len(c.Records))
		}
		if ch, err := tlscap.ParseClientHello(c.Message); err == nil {
			if _, err := json.Marshal(ch.Raw(c.RecordVersion())); err != nil {
				t.Fatalf("raw view does not encode: %v", err)
			}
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
	f.Fuzz(func(t *testing.T, msg []byte) {
		ch, err := tlscap.ParseClientHello(msg)
		if err != nil {
			return
		}
		var total int
		for _, e := range ch.Extensions {
			total += 4 + len(e.Data)
		}
		if total > len(msg) {
			t.Fatalf("extensions (%d bytes) exceed the message (%d bytes)", total, len(msg))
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
