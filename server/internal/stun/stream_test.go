package stun

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/logging"
	pionstun "github.com/pion/stun/v3"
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
func serveStreams(t *testing.T, rec store.Recorder, streams []Stream, opts ...func(*Config)) (*Server, net.PacketConn, func()) {
	t.Helper()
	pc := listen(t)
	cfg := Config{Instance: "a", Secret: testSecret, HoldWindow: 200 * time.Millisecond, Streams: streams}
	for _, o := range opts {
		o(&cfg)
	}
	srv, err := New(cfg, rec)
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
	if _, err := streamClient(t, tcpConn, user, cred).Allocate(); err == nil || !strings.Contains(err.Error(), "486") {
		t.Fatal("an allocation over TCP was granted")
	}
	tlsConn, err := tls.Dial("tcp4", tlsL.Addr().String(), &tls.Config{RootCAs: pool, ServerName: "turn.lab.example"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := streamClient(t, tlsConn, user, cred).Allocate(); err == nil || !strings.Contains(err.Error(), "486") {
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

// counts is a StreamCounter for the tests.
type counts struct {
	mu sync.Mutex
	n  map[string]int
}

func (c *counts) add(what, transport string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.n == nil {
		c.n = map[string]int{}
	}
	c.n[what+" "+transport]++
}

func (c *counts) Opened(transport string)  { c.add("opened", transport) }
func (c *counts) Closed(transport string)  { c.add("closed", transport) }
func (c *counts) Refused(transport string) { c.add("refused", transport) }

func (c *counts) get(key string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.n[key]
}

// A connection whose allocation was refused ends: the client reads the answer, 486, and then the
// end of the stream, within streamLinger, and its slot is free again (review round 1 of #130: a
// browser keeps it open, and its network's slots were held 10 s each). The counts say so.
func TestRefusedStreamEnds(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	rec.AddNonce(testNonce, "sid-stun")
	conf, pool := selfSignedTLS(t)
	tcpL, tlsL := listenTCP(t), listenTCP(t)
	var c counts
	srv, _, _ := serveStreams(t, rec, []Stream{{Listener: tcpL}, {Listener: tlsL, TLS: conf}},
		func(cfg *Config) { cfg.StreamCounts = &c })
	user, cred, err := Credentials(testSecret, testNonce, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	dials := map[string]func() (net.Conn, error){
		TransportTCP: func() (net.Conn, error) { return net.Dial("tcp4", tcpL.Addr().String()) },
		TransportTLS: func() (net.Conn, error) {
			return tls.Dial("tcp4", tlsL.Addr().String(), &tls.Config{RootCAs: pool, ServerName: "turn.lab.example"})
		},
	}
	for transport, dial := range dials {
		conn, err := dial()
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		// The client's own reads, so that it sees the end of the stream: pion's client reads
		// through the STUN connection and gives up on an error.
		m := pionstun.MustBuild(pionstun.TransactionID, pionstun.NewType(pionstun.MethodAllocate, pionstun.ClassRequest),
			requestUDP)
		if _, err := conn.Write(m.Raw); err != nil {
			t.Fatal(err)
		}
		r := bufio.NewReader(conn)
		nonce, realm := readAnswer(t, r, 401)
		auth := pionstun.MustBuild(pionstun.TransactionID, pionstun.NewType(pionstun.MethodAllocate, pionstun.ClassRequest),
			requestUDP, pionstun.NewUsername(user), realm, nonce,
			pionstun.NewLongTermIntegrity(user, DefaultRealm, cred), pionstun.Fingerprint)
		start := time.Now()
		if _, err := conn.Write(auth.Raw); err != nil {
			t.Fatal(err)
		}
		readAnswer(t, r, 486)
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		if _, err := r.ReadByte(); !errors.Is(err, io.EOF) {
			t.Errorf("%s: after the 486, %v, want the end of the stream", transport, err)
		}
		if took := time.Since(start); took > streamLinger+time.Second {
			t.Errorf("%s: the stream ended after %v", transport, took)
		}
		conn.Close() // as a browser does once it reads the end
		waitFor(t, transport+" slot freed", func() bool {
			srv.streams.mu.Lock()
			defer srv.streams.mu.Unlock()
			return srv.streams.total == 0
		})
		if c.get("opened "+transport) != 1 || c.get("closed "+transport) != 1 {
			t.Errorf("%s: counts %v", transport, c.n)
		}
	}
	// A first byte that cannot start a STUN message closes the stream at once.
	conn, err := net.Dial("tcp4", tcpL.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	start := time.Now()
	conn.Write([]byte{0x40}) // the start of ChannelData
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := conn.Read(make([]byte, 1)); err == nil || time.Since(start) > time.Second {
		t.Errorf("one byte of ChannelData: %v after %v", err, time.Since(start))
	}
}

// requestUDP is REQUESTED-TRANSPORT UDP, as browsers ask for it.
var requestUDP = pionstun.RawAttribute{Type: pionstun.AttrRequestedTransport, Value: []byte{17, 0, 0, 0}}

// readAnswer reads one STUN message of the stream and checks that it is an error response with
// code; it returns the NONCE and REALM of a 401.
func readAnswer(t *testing.T, r *bufio.Reader, code pionstun.ErrorCode) (pionstun.Nonce, pionstun.Realm) {
	t.Helper()
	hdr := make([]byte, stunHeader)
	if _, err := io.ReadFull(r, hdr); err != nil {
		t.Fatalf("the answer %d: %v", code, err)
	}
	b := append(hdr, make([]byte, binary.BigEndian.Uint16(hdr[2:4]))...)
	if _, err := io.ReadFull(r, b[stunHeader:]); err != nil {
		t.Fatal(err)
	}
	m := &pionstun.Message{Raw: b}
	if err := m.Decode(); err != nil {
		t.Fatal(err)
	}
	var ec pionstun.ErrorCodeAttribute
	if err := ec.GetFrom(m); err != nil || ec.Code != code {
		t.Fatalf("answer %v, %v, want %d", m, ec, code)
	}
	var nonce pionstun.Nonce
	var realm pionstun.Realm
	_ = nonce.GetFrom(m)
	_ = realm.GetFrom(m)
	return nonce, realm
}
