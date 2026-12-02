package quiccap

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/big"
	"net"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/quic-go/quic-go/http3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

func selfSigned(t *testing.T) (tls.Certificate, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "localhost"},
		DNSNames:     []string{"localhost"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, _ := x509.ParseCertificate(der)
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}, pool
}

func TestNewValidates(t *testing.T) {
	cert, _ := selfSigned(t)
	rec := probe.NewMemoryRecorder()
	h := http.NotFoundHandler()
	good := &tls.Config{Certificates: []tls.Certificate{cert}}
	for name, err := range map[string]error{
		"no recorder": func() error { _, err := New(Config{}, nil, good, h); return err }(),
		"no certs":    func() error { _, err := New(Config{}, rec, &tls.Config{}, h); return err }(),
		"no handler":  func() error { _, err := New(Config{}, rec, good, nil); return err }(),
	} {
		if err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	s, err := New(Config{}, rec, good, h)
	if err != nil || s.Name() != "quiccap" {
		t.Fatal(err)
	}
	if err := s.Run(context.Background()); err == nil {
		t.Fatal("Run without Listen succeeded")
	}
}

// The RFC 9001 client Initial: the flow decrypts it, keeps the datagram and reassembles the
// ClientHello; retransmissions and short datagrams change nothing.
func TestTrackRFCPacket(t *testing.T) {
	cert, _ := selfSigned(t)
	s, err := New(Config{Instance: "h3"}, probe.NewMemoryRecorder(), &tls.Config{Certificates: []tls.Certificate{cert}}, http.NotFoundHandler())
	if err != nil {
		t.Fatal(err)
	}
	packet := readHex(t, "rfc9001-a2-packet.hex")
	src := &net.UDPAddr{IP: net.IPv4(198, 51, 100, 7), Port: 50000}
	s.track(packet, src)
	s.track(packet, src)
	s.track(packet[:1199], src)
	f := s.flows[src.String()]
	if f == nil {
		t.Fatal("no flow")
	}
	m := f.meta
	if !m.Complete || m.Version != Version1 || m.DCID != "8394c8f03e515708" || m.Instance != "h3" ||
		len(m.Datagrams) != 1 || m.DatagramSizes[0] != 1200 {
		t.Fatalf("meta %+v", m)
	}
	raw, _ := base64.StdEncoding.DecodeString(m.Datagrams[0])
	if string(raw) != string(packet) {
		t.Fatal("datagram not stored as received")
	}
	if len(m.Packets) != 1 || m.Packets[0].PacketNumber == nil || *m.Packets[0].PacketNumber != 2 {
		t.Fatalf("packets %+v", m.Packets)
	}
	if len(m.TransportParameters) != 8 || m.SNI != "example.com" || !slices.Contains(m.TLSExtensions, 0x39) {
		t.Fatalf("hello fields %+v", m)
	}
	crypto := readHex(t, "rfc9001-a2-crypto-frame.hex")
	if string(f.hello) != string(crypto[4:]) { // CRYPTO frame header: type, offset, length
		t.Fatalf("ClientHello %x", f.hello[:8])
	}
	s.expire(time.Now().Add(time.Hour))
	if len(s.flows) != 0 {
		t.Fatal("expired flow kept")
	}
}

// A real quic-go client and server: the connection is registered with its first flight, and
// handlers see its id.
func TestServeHTTP3(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	cert, pool := selfSigned(t)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, ok := store.ConnIDFrom(r.Context())
		if !ok {
			http.Error(w, "no connection id", http.StatusInternalServerError)
			return
		}
		_ = rec.BindConn(r.Context(), id, "sid-h3")
		_, _ = io.WriteString(w, id)
	})
	s, err := New(Config{Instance: "h3"}, rec, &tls.Config{Certificates: []tls.Certificate{cert}}, handler)
	if err != nil {
		t.Fatal(err)
	}
	udp, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Serve(ctx, udp) }()
	defer func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()

	tr := &http3.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, ServerName: "localhost"}}
	defer tr.Close()
	client := &http.Client{Transport: tr, Timeout: 5 * time.Second}
	var ids []string
	for range 2 {
		resp, err := client.Get("https://" + udp.LocalAddr().String() + "/")
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status %d: %s", resp.StatusCode, body)
		}
		ids = append(ids, string(body))
	}
	if ids[0] != ids[1] {
		t.Fatalf("two requests on one connection got ids %v", ids)
	}

	conns := rec.Conns()
	if len(conns) != 1 {
		t.Fatalf("connections %+v", conns)
	}
	c := conns[0]
	if c.Conn.ID != ids[0] || c.Conn.Transport != "quic" || c.Conn.Listener != "quic" || len(c.Sessions) != 1 {
		t.Fatalf("connection %+v", c.Conn)
	}
	if len(c.Captures) != 1 || c.Captures[0].Kind != store.CaptureQUICInitial || c.Captures[0].MediaType != MediaType {
		t.Fatalf("captures %+v", c.Captures)
	}
	if content := c.Captures[0].Content; len(content) < 4 || content[0] != 0x01 {
		t.Fatalf("capture content is not a ClientHello: %x", content)
	}
	var m Initial
	if err := json.Unmarshal(c.Captures[0].Meta, &m); err != nil {
		t.Fatal(err)
	}
	if !m.Complete || m.Version != Version1 || len(m.ALPN) == 0 || m.ALPN[0] != "h3" || m.SNI != "localhost" {
		t.Fatalf("meta %+v", m)
	}
	var sawSCID bool
	for _, p := range m.TransportParameters {
		sawSCID = sawSCID || p.Name == "initial_source_connection_id"
	}
	if !sawSCID || m.TransportParametersExtension != extQUICTransportParameters {
		t.Fatalf("transport parameters %+v", m.TransportParameters)
	}
	for _, d := range m.DatagramSizes {
		if d < minInitialDatagram {
			t.Fatalf("datagram sizes %v", m.DatagramSizes)
		}
	}
}
