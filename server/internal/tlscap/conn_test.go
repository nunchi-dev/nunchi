package tlscap_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"io"
	"math/big"
	"net"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

// selfSigned returns a throwaway certificate for lab.example.
func selfSigned(t testing.TB) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "lab.example"},
		DNSNames:     []string{"lab.example"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

// TestPeekThenHandshake captures a real crypto/tls ClientHello and completes the handshake on
// the replayed connection, as the capture front server does.
func TestPeekThenHandshake(t *testing.T) {
	serverSide, clientSide := net.Pipe()
	defer serverSide.Close()
	defer clientSide.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	clientErr := make(chan error, 1)
	go func() {
		client := tls.Client(clientSide, &tls.Config{
			ServerName:         "lab.example",
			NextProtos:         []string{"h2", "http/1.1"},
			InsecureSkipVerify: true, // throwaway certificate
		})
		if err := client.HandshakeContext(ctx); err != nil {
			clientErr <- err
			return
		}
		_, err := client.Write([]byte("ping"))
		clientErr <- err
	}()

	capture, replay, err := tlscap.Peek(serverSide, 0)
	if err != nil {
		t.Fatalf("Peek: %v", err)
	}
	ch, err := tlscap.ParseClientHello(capture.Message)
	if err != nil {
		t.Fatalf("ParseClientHello: %v", err)
	}
	if ch.ServerName != "lab.example" || !slices.Equal(ch.ALPN, []string{"h2", "http/1.1"}) {
		t.Errorf("sni %q alpn %q", ch.ServerName, ch.ALPN)
	}
	if !slices.Contains(ch.SupportedVersions, 0x0304) || len(ch.KeyShares) == 0 {
		t.Errorf("versions %x key shares %+v", ch.SupportedVersions, ch.KeyShares)
	}

	server := tls.Server(replay, &tls.Config{
		Certificates: []tls.Certificate{selfSigned(t)},
		NextProtos:   []string{"h2", "http/1.1"},
	})
	if err := server.HandshakeContext(ctx); err != nil {
		t.Fatalf("server handshake on the replayed conn: %v", err)
	}
	if got := server.ConnectionState().NegotiatedProtocol; got != "h2" {
		t.Errorf("negotiated %q, want h2", got)
	}
	buf := make([]byte, 4)
	if _, err := server.Read(buf); err != nil || string(buf) != "ping" {
		t.Fatalf("application data after replay: %q, %v", buf, err)
	}
	if err := <-clientErr; err != nil {
		t.Fatalf("client: %v", err)
	}
}

// reframingProxy relays bytes between a client end and a server end, replacing the client's first
// record, which carries its ClientHello, by reframe(msg). The channel delivers the original
// ClientHello message, or is closed without a value if the proxy failed to read it.
func reframingProxy(t *testing.T, reframe func(msg []byte) []byte) (clientEnd, serverEnd net.Conn, hello <-chan []byte) {
	t.Helper()
	clientEnd, toClient := net.Pipe()
	toServer, serverEnd := net.Pipe()
	original := make(chan []byte, 1)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { // client to server
		defer wg.Done()
		defer toServer.Close()
		defer close(original)
		var hdr [5]byte
		if _, err := io.ReadFull(toClient, hdr[:]); err != nil || hdr[0] != 0x16 {
			return
		}
		msg := make([]byte, int(hdr[3])<<8|int(hdr[4]))
		if _, err := io.ReadFull(toClient, msg); err != nil {
			return
		}
		original <- msg
		if _, err := toServer.Write(reframe(msg)); err != nil {
			return
		}
		_, _ = io.Copy(toServer, toClient)
	}()
	go func() { // server to client
		defer wg.Done()
		defer toClient.Close()
		_, _ = io.Copy(toClient, toServer)
	}()
	t.Cleanup(func() {
		for _, c := range []net.Conn{clientEnd, toClient, toServer, serverEnd} {
			c.Close()
		}
		wg.Wait()
	})
	return clientEnd, serverEnd, original
}

// TestPeekReframedClientHelloThenHandshake reframes the first record of a real crypto/tls client
// in ways that crypto/tls's server accepts, captures the ClientHello with Peek and completes the
// handshake on the replayed connection: whatever crypto/tls serves, tlscap must have captured.
func TestPeekReframedClientHelloThenHandshake(t *testing.T) {
	cert := selfSigned(t)
	warning := tlstest.Alert(0x0301, 1, 90)
	cases := []struct {
		name    string
		reframe func(msg []byte) []byte
		layout  func(msgLen int) []tlscap.Record // nil: only the consistency of the layout is checked
	}{
		{
			name:    "record version 0x0000",
			reframe: func(msg []byte) []byte { return tlstest.Records(msg, 0x0000) },
			layout:  func(n int) []tlscap.Record { return []tlscap.Record{{Version: 0x0000, Length: n}} },
		},
		{
			name:    "record version 0x0200 in two records",
			reframe: func(msg []byte) []byte { return tlstest.Records(msg, 0x0200, 100) },
			layout: func(n int) []tlscap.Record {
				return []tlscap.Record{{Version: 0x0200, Length: 100}, {Version: 0x0200, Length: n - 100}}
			},
		},
		{
			name:    "leading warning alert",
			reframe: func(msg []byte) []byte { return concat(warning, tlstest.Records(msg, 0x0301)) },
			layout: func(n int) []tlscap.Record {
				return []tlscap.Record{{ContentType: 21, Version: 0x0301, Length: 2}, {Version: 0x0301, Length: n}}
			},
		},
		{
			name:    "one-byte records",
			reframe: func(msg []byte) []byte { return tlstest.Records(msg, 0x0303, pattern(len(msg), 1)...) },
			layout:  func(n int) []tlscap.Record { return []tlscap.Record{{Version: 0x0303, Length: 1, Count: n}} },
		},
		{
			name: "one-byte records after 16 warning alerts each",
			reframe: func(msg []byte) []byte {
				var out []byte
				for i := range msg {
					out = append(out, bytes.Repeat(warning, 16)...)
					out = append(out, tlstest.Record(0x16, 0x0301, msg[i:i+1])...)
				}
				return out
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clientEnd, serverEnd, hello := reframingProxy(t, tc.reframe)
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			clientErr := make(chan error, 1)
			go func() {
				client := tls.Client(clientEnd, &tls.Config{
					ServerName:         "lab.example",
					NextProtos:         []string{"h2", "http/1.1"},
					InsecureSkipVerify: true, // throwaway certificate
				})
				if err := client.HandshakeContext(ctx); err != nil {
					clientErr <- err
					return
				}
				_, err := client.Write([]byte("ping"))
				clientErr <- err
			}()

			if err := serverEnd.SetDeadline(time.Now().Add(30 * time.Second)); err != nil {
				t.Fatal(err)
			}
			capture, replay, err := tlscap.Peek(serverEnd, 0)
			if err != nil {
				t.Fatalf("Peek: %v", err)
			}
			msg := <-hello
			if len(msg) == 0 || !bytes.Equal(capture.Message, msg) {
				t.Fatalf("captured %d bytes, the client sent a ClientHello of %d bytes", len(capture.Message), len(msg))
			}
			ch, err := tlscap.ParseClientHello(capture.Message)
			if err != nil {
				t.Fatalf("ParseClientHello: %v", err)
			}
			if ch.ServerName != "lab.example" || !slices.Equal(ch.ALPN, []string{"h2", "http/1.1"}) {
				t.Errorf("sni %q alpn %q", ch.ServerName, ch.ALPN)
			}
			if tc.layout != nil {
				if want := tc.layout(len(msg)); !slices.Equal(capture.Records, want) {
					t.Errorf("records = %+v, want %+v", capture.Records, want)
				}
			}
			consumed := tc.reframe(msg)
			if want := replayOf(consumed); !bytes.Equal(capture.Wire, want) {
				t.Errorf("wire holds %d bytes, want %d: the %d consumed without the skipped alerts", len(capture.Wire), len(want), len(consumed))
			}
			checkLayout(t, capture, consumed, true)

			server := tls.Server(replay, &tls.Config{
				Certificates: []tls.Certificate{cert},
				NextProtos:   []string{"h2", "http/1.1"},
			})
			if err := server.HandshakeContext(ctx); err != nil {
				t.Fatalf("server handshake on the replayed conn: %v", err)
			}
			buf := make([]byte, 4)
			if _, err := io.ReadFull(server, buf); err != nil || string(buf) != "ping" {
				t.Fatalf("application data after replay: %q, %v", buf, err)
			}
			if err := <-clientErr; err != nil {
				t.Fatalf("client: %v", err)
			}
		})
	}
}

// TestPeekReplaysNonTLS checks that plain HTTP sent to the TLS port is replayed intact.
func TestPeekReplaysNonTLS(t *testing.T) {
	serverSide, clientSide := net.Pipe()
	defer serverSide.Close()
	go func() {
		_, _ = clientSide.Write([]byte("GET / HTTP/1.1\r\n\r\n"))
		clientSide.Close()
	}()
	_, replay, err := tlscap.Peek(serverSide, 0)
	if err == nil {
		t.Fatalf("Peek accepted plain HTTP")
	}
	buf := make([]byte, 64)
	n, _ := replay.Read(buf)
	m, _ := replay.Read(buf[n:])
	if got := string(buf[:n+m]); got != "GET / HTTP/1.1\r\n\r\n" {
		t.Errorf("replayed %q", got)
	}
}
