package tlscap_test

import (
	"bytes"
	"crypto/tls"
	"errors"
	"net"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

// scriptedConn is a net.Conn that reads a fixed input and discards what is written to it.
type scriptedConn struct{ in *bytes.Reader }

func (c scriptedConn) Read(p []byte) (int, error)     { return c.in.Read(p) }
func (scriptedConn) Write(p []byte) (int, error)      { return len(p), nil }
func (scriptedConn) Close() error                     { return nil }
func (scriptedConn) LocalAddr() net.Addr              { return &net.TCPAddr{} }
func (scriptedConn) RemoteAddr() net.Addr             { return &net.TCPAddr{} }
func (scriptedConn) SetDeadline(time.Time) error      { return nil }
func (scriptedConn) SetReadDeadline(time.Time) error  { return nil }
func (scriptedConn) SetWriteDeadline(time.Time) error { return nil }

var errStopHandshake = errors.New("handshake stopped after the ClientHello")

// cryptoTLSAccepts reports whether crypto/tls's server reads wire as the start of a handshake.
func cryptoTLSAccepts(wire []byte) bool {
	return cryptoTLSReadsHello(scriptedConn{bytes.NewReader(wire)})
}

// cryptoTLSReadsHello reports whether crypto/tls's server reads a ClientHello from conn: it has
// read the records and parsed the ClientHello when it calls GetConfigForClient, where the
// handshake is stopped.
func cryptoTLSReadsHello(conn net.Conn) bool {
	accepted := false
	server := tls.Server(conn, &tls.Config{
		GetConfigForClient: func(*tls.ClientHelloInfo) (*tls.Config, error) {
			accepted = true
			return nil, errStopHandshake
		},
	})
	_ = server.Handshake()
	return accepted
}

// captureError runs ReadClientHello, with the default limit, and ParseClientHello on wire and
// returns the first error, or nil when tlscap captures and decodes the ClientHello.
func captureError(wire []byte) error {
	c, err := tlscap.ReadClientHello(bytes.NewReader(wire), 0)
	if err != nil {
		return err
	}
	_, err = tlscap.ParseClientHello(c.Message)
	return err
}

// Past the bound on Capture.Wire, Peek fails although crypto/tls accepts the stream. The replayed
// connection still hands crypto/tls every byte Peek consumed, and crypto/tls reads the rest from
// the connection itself, so a caller that serves the connection after the error lets crypto/tls
// serve or refuse the client.
func TestPeekPastTheWireBoundReplays(t *testing.T) {
	wire := alertsBeforeEachByte(helloWithBody(t, 8<<10))
	if !cryptoTLSAccepts(wire) {
		t.Fatalf("crypto/tls refuses %d bytes of one-byte records after 16 warning alerts each", len(wire))
	}
	capture, replay, err := tlscap.Peek(scriptedConn{bytes.NewReader(wire)}, 0)
	if !errors.Is(err, tlscap.ErrTooLarge) || len(capture.Wire) > tlscap.MaxWire(tlscap.DefaultMaxClientHello) {
		t.Fatalf("Peek: %v, wire %d bytes, bound %d", err, len(capture.Wire), tlscap.MaxWire(tlscap.DefaultMaxClientHello))
	}
	if !bytes.HasPrefix(wire, capture.Wire) {
		t.Fatalf("wire is not the prefix of the stream that Peek consumed")
	}
	if !cryptoTLSReadsHello(replay) {
		t.Errorf("crypto/tls did not read the ClientHello through the replayed connection")
	}
}

// TestAcceptanceMatchesCryptoTLS runs crypto/tls's server and tlscap on the same bytes. Each case
// states crypto/tls's verdict, which is checked too, so the test fails if a later crypto/tls
// changes its mind.
func TestAcceptanceMatchesCryptoTLS(t *testing.T) {
	msg := chromeMessage()
	records := tlstest.Records(msg, 0x0301)
	warning := tlstest.Alert(0x0301, 1, 90)
	frag := func(b []byte, version uint16) []byte { return tlstest.Records(b, version) }
	big := helloWithBody(t, tlscap.DefaultMaxClientHello)
	tooBig := helloWithBody(t, tlscap.DefaultMaxClientHello+1)
	longSessionID := tlstest.Hello{
		Version:      0x0303,
		SessionID:    make([]byte, 40),
		CipherSuites: []uint16{0x1301},
		Extensions:   []tlstest.Ext{tlstest.Versions(0x0304)},
	}.Message()
	cases := []struct {
		name   string
		wire   []byte
		accept bool
	}{
		{"one record", records, true},
		{"record version 0x0000", frag(msg, 0x0000), true},
		{"record version 0x0200", frag(msg, 0x0200), true},
		{"record version 0x0fff", frag(msg, 0x0fff), true},
		{"record version 0x1000", frag(msg, 0x1000), false},
		{"versions differ between fragments", concat(frag(msg[:10], 0x0000), frag(msg[10:], 0x0303)), true},
		{"one-byte records", tlstest.Records(msg, 0x0301, pattern(len(msg), 1)...), true},
		{"leading warning alert", concat([]byte{0x15, 0x03, 0x01, 0x00, 0x02, 0x01, 0x5a}, records), true},
		{"warning alert version 0x0000", concat(tlstest.Alert(0x0000, 1, 90), records), true},
		{"warning alert version 0x1000", concat(tlstest.Alert(0x1000, 1, 90), records), false},
		{"16 leading warning alerts", concat(bytes.Repeat(warning, 16), records), true},
		{"17 leading warning alerts", concat(bytes.Repeat(warning, 17), records), false},
		{"16 warning alerts between fragments", concat(frag(msg[:3], 0x0301), bytes.Repeat(warning, 16), frag(msg[3:], 0x0301)), true},
		{"17 warning alerts between fragments", concat(frag(msg[:3], 0x0301), bytes.Repeat(warning, 17), frag(msg[3:], 0x0301)), false},
		{"fatal alert", concat(tlstest.Alert(0x0301, 2, 40), records), false},
		{"warning close_notify", concat(tlstest.Alert(0x0301, 1, 0), records), false},
		{"alert level 3", concat(tlstest.Alert(0x0301, 3, 90), records), false},
		{"alert of three bytes", concat(tlstest.Record(0x15, 0x0301, []byte{1, 90, 0}), records), false},
		{"change_cipher_spec first", concat(tlstest.Record(0x14, 0x0301, []byte{1}), records), false},
		{"zero-length handshake record", concat(tlstest.Record(0x16, 0x0301, nil), records), false},
		{"body of 65536 bytes", tlstest.Records(big, 0x0301, 16384, 16384, 16384, 16384), true},
		{"body of 65537 bytes", tlstest.Records(tooBig, 0x0301, 16384, 16384, 16384, 16384), false},
		{"40-byte session id", tlstest.Records(longSessionID, 0x0301), true},
		{"plain HTTP", []byte("GET / HTTP/1.1\r\nHost: lab.example\r\n\r\n"), false},
		{"SSLv2 hello", []byte{0x80, 0x2e, 0x01, 0x03, 0x01, 0x00, 0x15, 0x00, 0x00, 0x00, 0x10}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := cryptoTLSAccepts(tc.wire); got != tc.accept {
				t.Fatalf("crypto/tls accepts = %v, want %v", got, tc.accept)
			}
			if err := captureError(tc.wire); (err == nil) != tc.accept {
				t.Errorf("tlscap error = %v, crypto/tls accepts = %v", err, tc.accept)
			}
		})
	}
}
