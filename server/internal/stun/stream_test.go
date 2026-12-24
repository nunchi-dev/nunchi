package stun

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"io"
	"math/big"
	"net"
	"testing"
	"time"

	"github.com/pion/logging"
	"github.com/pion/turn/v4"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

func selfSignedTLS(t *testing.T) (*tls.Config, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "turn.lab.example"},
		DNSNames: []string{"turn.lab.example"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, _ := x509.ParseCertificate(der)
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	return &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}}, MinVersion: tls.VersionTLS12}, pool
}

func listenTCP(t *testing.T) net.Listener {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	return l
}

// serveStreams runs a module on a UDP socket and the given streams until the test ends.
func serveStreams(t *testing.T, rec store.Recorder, streams []Stream) (*Server, net.PacketConn, func()) {
	t.Helper()
	pc := listen(t)
	srv, err := New(Config{Instance: "a", Secret: testSecret, HoldWindow: 200 * time.Millisecond, Streams: streams}, rec)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx, pc) }()
	stopped := false
	stop := func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	}
	t.Cleanup(stop)
	return srv, pc, stop
}

// streamClient is a pion TURN client over a TCP or TLS connection.
func streamClient(t *testing.T, conn net.Conn, username, password string) *turn.Client {
	t.Helper()
	quiet := logging.NewDefaultLoggerFactory()
	quiet.Writer = io.Discard
	c, err := turn.NewClient(&turn.ClientConfig{
		STUNServerAddr: conn.RemoteAddr().String(), TURNServerAddr: conn.RemoteAddr().String(),
		Username: username, Password: password, Realm: DefaultRealm,
		Conn: turn.NewSTUNConn(conn), LoggerFactory: quiet,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Listen(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close(); _ = conn.Close() })
	return c
}

// A browser that reaches the probe over TCP or TLS is recorded as over UDP, with the transport and
// the stream listener's address; its allocation is refused as well.
func TestTURNOverTCPAndTLS(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	rec.AddNonce(testNonce, "sid-stun")
	conf, pool := selfSignedTLS(t)
	tcpL, tlsL := listenTCP(t), listenTCP(t)
	serveStreams(t, rec, []Stream{{Listener: tcpL}, {Listener: tlsL, TLS: conf}})
	user, cred, err := Credentials(testSecret, testNonce, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}

	tcpConn, err := net.Dial("tcp4", tcpL.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := streamClient(t, tcpConn, user, cred).Allocate(); err == nil {
		t.Fatal("an allocation over TCP was granted")
	}
	tlsConn, err := tls.Dial("tcp4", tlsL.Addr().String(), &tls.Config{RootCAs: pool, ServerName: "turn.lab.example"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := streamClient(t, tlsConn, user, cred).Allocate(); err == nil {
		t.Fatal("an allocation over TLS was granted")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// Allocate (401), Allocate (authenticated) and turn-auth on each.
	if err := rec.WaitFor(ctx, func() bool { return len(rec.ByNonce(testNonce)) >= 6 }); err != nil {
		t.Fatalf("observations %+v", rec.ByNonce(testNonce))
	}
	seen := map[string]int{}
	for _, o := range rec.ByNonce(testNonce) {
		var d struct {
			stunData
			Transport string `json:"transport"`
		}
		d.stunData = decode(t, o)
		if err := json.Unmarshal(o.Data, &d); err != nil {
			t.Fatal(err)
		}
		switch d.Transport {
		case TransportTCP:
			if d.Server != tcpL.Addr().String() || d.Client != tcpConn.LocalAddr().String() {
				t.Errorf("TCP record %s -> %s", d.Client, d.Server)
			}
		case TransportTLS:
			if d.Server != tlsL.Addr().String() || d.Client != tlsConn.LocalAddr().String() {
				t.Errorf("TLS record %s -> %s", d.Client, d.Server)
			}
		default:
			t.Errorf("a record over %q", d.Transport)
		}
		seen[d.Transport+" "+d.Type]++
	}
	for _, k := range []string{"tcp message", "tcp turn-auth", "tls message", "tls turn-auth"} {
		if seen[k] == 0 {
			t.Errorf("no %s in %v", k, seen)
		}
	}
	// Neither counts towards the NAT's mapping, which UDP alone tells.
	var lines []byte
	for _, o := range rec.ByNonce(testNonce) {
		lines = append(append(lines, o.Data...), '\n')
	}
	if m := MappingsFromRecords(lines); len(m) != 0 {
		t.Errorf("mappings from streams: %+v", m)
	}
}

// A stream that sends anything but STUN messages is closed, and so is one past the limit of its
// network; Serve closes the streams still open when it ends.
func TestStreamLimits(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	l := listenTCP(t)
	srv, _, stop := serveStreams(t, rec, []Stream{{Listener: l}})
	closed := func(c net.Conn) bool {
		_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
		_, err := c.Read(make([]byte, 64))
		return err != nil
	}

	junk, err := net.Dial("tcp4", l.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	junk.Write([]byte("GET / HTTP/1.1\r\nHost: x\r\n\r\n"))
	if !closed(junk) {
		t.Error("a stream of HTTP stays open")
	}
	junk.Close()

	var open []net.Conn
	for range maxStreamsPerNetwork {
		c, err := net.Dial("tcp4", l.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		open = append(open, c)
	}
	waitFor(t, "the streams are held", func() bool {
		srv.streams.mu.Lock()
		defer srv.streams.mu.Unlock()
		return srv.streams.total == maxStreamsPerNetwork
	})
	over, err := net.Dial("tcp4", l.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	if !closed(over) {
		t.Error("a stream past the network's limit stays open")
	}
	stop()
	for i, c := range open {
		if !closed(c) {
			t.Errorf("stream %d stays open after Serve", i)
		}
		c.Close()
	}
	srv.streams.mu.Lock()
	defer srv.streams.mu.Unlock()
	if srv.streams.total != 0 || len(srv.streams.by) != 0 {
		t.Errorf("%d streams counted, %v", srv.streams.total, srv.streams.by)
	}
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !cond(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%s: not within 5 s", what)
		}
	}
}
