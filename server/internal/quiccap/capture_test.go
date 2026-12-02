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
)

const testToken = "hqqrfwcjrhnjiv3ozodkszzs"

func TestCapturerRecordsRFCPacketUnattributedOnClose(t *testing.T) {
	sink := probe.NewMemorySink()
	c, err := New(Config{Instance: "h3", Sink: sink})
	if err != nil {
		t.Fatal(err)
	}
	packet := readHex(t, "rfc9001-a2-packet.hex")
	src := &net.UDPAddr{IP: net.IPv4(198, 51, 100, 7), Port: 50000}
	dst := &net.UDPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 443}
	c.observe(packet, src, dst)
	c.observe(packet, src, dst) // retransmission: ignored
	c.observe(packet[:1199], src, dst)
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	all := sink.All()
	if len(all) != 1 || all[0].Token != "" || all[0].File != probe.FileQUIC || all[0].Signal != probe.SignalQUIC {
		t.Fatalf("observations %+v", all)
	}
	var rec Capture
	if err := json.Unmarshal(all[0].Record, &rec); err != nil {
		t.Fatal(err)
	}
	if rec.Kind != "initial" || !rec.Complete || rec.Version != Version1 || rec.DCID != "8394c8f03e515708" ||
		rec.Client != "198.51.100.7:50000" || len(rec.Datagrams) != 1 || rec.DatagramSizes[0] != 1200 {
		t.Fatalf("capture %+v", rec)
	}
	raw, _ := base64.StdEncoding.DecodeString(rec.Datagrams[0])
	if string(raw) != string(packet) {
		t.Fatal("datagram not stored as received")
	}
	if len(rec.Packets) != 1 || rec.Packets[0].PacketNumber == nil || *rec.Packets[0].PacketNumber != 2 {
		t.Fatalf("packets %+v", rec.Packets)
	}
	if len(rec.TransportParameters) != 8 || rec.SNI != "example.com" || !slices.Contains(rec.TLSExtensions, 0x39) {
		t.Fatalf("hello fields %+v", rec)
	}
}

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

// A real quic-go client and server: the capture is recorded under the token of the first request
// that names a session.
func TestCapturerWithHTTP3(t *testing.T) {
	sink := probe.NewMemorySink()
	capt, err := New(Config{Instance: "h3", Sink: sink})
	if err != nil {
		t.Fatal(err)
	}
	defer capt.Close()

	cert, pool := selfSigned(t)
	udp, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	tokenOf := func(r *http.Request) string { return r.URL.Query().Get("t") }
	srv := &http3.Server{
		TLSConfig:   http3.ConfigureTLSConfig(&tls.Config{Certificates: []tls.Certificate{cert}}),
		ConnContext: capt.ConnContext,
		Handler: capt.Middleware(tokenOf, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, "ok")
		})),
	}
	go func() { _ = srv.Serve(capt.Wrap(udp)) }()
	defer srv.Close()

	tr := &http3.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, ServerName: "localhost"}}
	defer tr.Close()
	client := &http.Client{Transport: tr, Timeout: 5 * time.Second}
	base := "https://" + udp.LocalAddr().String()
	for _, url := range []string{base + "/first", base + "/second?t=" + testToken, base + "/third?t=" + testToken} {
		resp, err := client.Get(url)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := sink.WaitFor(ctx, func(o []probe.Observation) bool { return len(o) >= 1 }); err != nil {
		t.Fatal(err)
	}
	all := sink.All()
	if len(all) != 1 || all[0].Token != testToken {
		t.Fatalf("observations %+v", all)
	}
	var rec Capture
	if err := json.Unmarshal(all[0].Record, &rec); err != nil {
		t.Fatal(err)
	}
	if !rec.Complete || rec.Version != Version1 || len(rec.ALPN) == 0 || rec.ALPN[0] != "h3" || rec.SNI != "localhost" {
		t.Fatalf("capture %+v", rec)
	}
	var sawSCID bool
	for _, p := range rec.TransportParameters {
		sawSCID = sawSCID || p.Name == "initial_source_connection_id"
	}
	if !sawSCID || rec.TransportParametersExtension != extQUICTransportParameters {
		t.Fatalf("transport parameters %+v", rec.TransportParameters)
	}
	for _, d := range rec.DatagramSizes {
		if d < minInitialDatagram {
			t.Fatalf("datagram sizes %v", rec.DatagramSizes)
		}
	}
}
