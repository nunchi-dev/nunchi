package tlscap_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"net"
	"slices"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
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
