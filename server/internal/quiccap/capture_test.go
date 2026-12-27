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
	"encoding/binary"
	"encoding/json"
	"io"
	"math/big"
	"net"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

func selfSigned(t testing.TB) (tls.Certificate, *x509.CertPool) {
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
	f := flowOf(s, src.String())
	if f == nil {
		t.Fatal("no flow")
	}
	m := metaOf(f)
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
		t.Fatalf("ClientHello %x", f.hello)
	}
	s.expire(time.Now().Add(time.Hour))
	if s.flows.Len() != 0 {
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
	if len(initials(c)) != 1 || initials(c)[0].Kind != store.CaptureQUICInitial || initials(c)[0].MediaType != MediaType {
		t.Fatalf("captures %+v", initials(c))
	}
	if content := initials(c)[0].Content; len(content) < 4 || content[0] != 0x01 {
		t.Fatalf("capture content is not a ClientHello: %x", content)
	}
	var m Initial
	if err := json.Unmarshal(initials(c)[0].Meta, &m); err != nil {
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

// Once the client has read the server's first Initial, it addresses the connection ID the server
// chose (quic-go's are 4 bytes) but keeps protecting Initials with the keys of the original one.
// A ClientHello completed by such a packet, a retransmission after loss for example, is still
// captured whole.
func TestTrackInitialsToTheServerConnectionID(t *testing.T) {
	cert, _ := selfSigned(t)
	s, err := New(Config{Instance: "h3"}, probe.NewMemoryRecorder(), &tls.Config{Certificates: []tls.Certificate{cert}}, http.NotFoundHandler())
	if err != nil {
		t.Fatal(err)
	}
	odcid, clientCID, serverCID := unhex(t, "0001020304050607"), unhex(t, "a0a1a2a3a4a5a6a7"), unhex(t, "b0b1b2b3")
	keys, err := newInitialKeys(Version1, odcid)
	if err != nil {
		t.Fatal(err)
	}
	hello := readHex(t, "rfc9001-a2-crypto-frame.hex")[4:] // CRYPTO frame header: type, offset, length
	half := len(hello) / 2
	first := sealClientInitial(t, keys, odcid, clientCID, 0, cryptoFrame(0, hello[:half]))
	rest := sealClientInitial(t, keys, serverCID, clientCID, 1, cryptoFrame(half, hello[half:]))

	src := &net.UDPAddr{IP: net.IPv4(198, 51, 100, 7), Port: 50000}
	s.track(first, src)
	f := flowOf(s, src.String())
	if f == nil || metaOf(f).Complete {
		t.Fatal("first datagram: want an incomplete flow")
	}

	// Initials to a short connection ID never start a flow: a client's first Initial carries at
	// least 8 bytes (RFC 9000, section 7.2).
	other := &net.UDPAddr{IP: net.IPv4(198, 51, 100, 8), Port: 50000}
	s.track(rest, other)
	if flowOf(s, other.String()) != nil {
		t.Fatal("flow started by an Initial to a short connection ID")
	}
	// One that the flow's keys do not open belongs to another connection and leaves the flow alone.
	otherKeys, err := newInitialKeys(Version1, unhex(t, "1011121314151617"))
	if err != nil {
		t.Fatal(err)
	}
	s.track(sealClientInitial(t, otherKeys, serverCID, clientCID, 1, cryptoFrame(half, hello[half:])), src)
	if flowOf(s, src.String()) != f || metaOf(f).Complete || len(metaOf(f).Datagrams) != 1 {
		t.Fatalf("a foreign Initial changed the flow: complete %v, %d datagram(s)", metaOf(f).Complete, len(metaOf(f).Datagrams))
	}

	s.track(rest, src)
	m := metaOf(f)
	if flowOf(s, src.String()) != f || !m.Complete || len(m.Packets) != 2 {
		t.Fatalf("after the Initial to the server's connection ID: complete %v, %d packet(s)", m.Complete, len(m.Packets))
	}
	if m.SNI != "example.com" || len(m.TransportParameters) != 8 || m.DCID != "0001020304050607" || m.Packets[1].DCID != "b0b1b2b3" {
		t.Fatalf("SNI %q, %d transport parameters, DCID %s, second packet to %s", m.SNI, len(m.TransportParameters), m.DCID, m.Packets[1].DCID)
	}
	if string(f.hello) != string(hello) {
		t.Fatalf("ClientHello %x", f.hello)
	}
}

// sealClientInitial builds a 1200-byte datagram holding one client Initial packet (QUIC v1, one-byte
// packet number) with frames and PADDING, protected with keys: the inverse of decryptInitial.
func sealClientInitial(t *testing.T, keys *initialKeys, dcid, scid []byte, pn byte, frames []byte) []byte {
	t.Helper()
	const pnLen, tagLen = 1, 16
	hdr := []byte{0xc0 | (pnLen - 1)} // long header, fixed bit, type Initial
	hdr = binary.BigEndian.AppendUint32(hdr, Version1)
	hdr = append(append(hdr, byte(len(dcid))), dcid...)
	hdr = append(append(hdr, byte(len(scid))), scid...)
	hdr = append(hdr, 0) // token length
	plain := make([]byte, minInitialDatagram-len(hdr)-2-pnLen-tagLen)
	if copy(plain, frames) < len(frames) {
		t.Fatal("frames do not fit")
	}
	hdr = appendVarint(hdr, uint64(pnLen+len(plain)+tagLen)) // Length, two bytes
	pnOffset := len(hdr)
	hdr = append(hdr, pn)
	nonce := slices.Clone(keys.iv)
	nonce[len(nonce)-1] ^= pn
	pkt := append(slices.Clone(hdr), keys.aead.Seal(nil, nonce, plain, hdr)...)
	var mask [16]byte
	keys.hp.Encrypt(mask[:], pkt[pnOffset+4:pnOffset+20])
	pkt[0] ^= mask[0] & 0x0f
	pkt[pnOffset] ^= mask[1]
	if len(pkt) != minInitialDatagram {
		t.Fatalf("datagram of %d bytes", len(pkt))
	}
	return pkt
}

func cryptoFrame(offset int, data []byte) []byte {
	f := appendVarint([]byte{0x06}, uint64(offset))
	return append(appendVarint(f, uint64(len(data))), data...)
}

// appendVarint appends v as a QUIC variable-length integer of one or two bytes.
func appendVarint(b []byte, v uint64) []byte {
	if v < 1<<6 {
		return append(b, byte(v))
	}
	return append(b, 0x40|byte(v>>8), byte(v))
}

// flowOf returns the tracked flow of a client address, or nil.
func flowOf(s *Server, addr string) *flow {
	f, _ := s.flows.Get(addr)
	return f
}

// metaOf returns the meta of a flow as a server with the instance "h3" records it.
func metaOf(f *flow) Initial {
	if hello, err := parseClientHello(f.hello); err == nil && f.seen == nil {
		f.seen = &hello // as crypto/tls does when a connection is made
	}
	m, _ := f.describe("h3")
	return m
}

func newTestServer(t *testing.T, cfg Config) *Server {
	t.Helper()
	cert, _ := selfSigned(t)
	s, err := New(cfg, probe.NewMemoryRecorder(), &tls.Config{Certificates: []tls.Certificate{cert}}, http.NotFoundHandler())
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// Datagrams that only look like Initials (right size, long header, 8-byte DCID, garbage payload)
// fail the AEAD check and never take a slot.
func TestTrackIgnoresJunk(t *testing.T) {
	s := newTestServer(t, Config{})
	junk := make([]byte, minInitialDatagram)
	if _, err := rand.Read(junk); err != nil {
		t.Fatal(err)
	}
	copy(junk, []byte{0xc0, 0, 0, 0, 1, 8, 1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0x44, 0x96}) // v1 Initial header
	for i := range 100 {
		s.track(junk, &net.UDPAddr{IP: net.IPv4(203, 0, 113, 9), Port: 40000 + i})
	}
	if s.flows.Len() != 0 {
		t.Fatalf("junk created %d flows", s.flows.Len())
	}
}

// A full table used to refuse every new flow, so about 140 crafted Initials per second stopped
// the capture for all visitors. Now the oldest unclaimed flow makes room, and one client IP holds
// only MaxFlowsPerPrefix flows.
func TestFlowTableEvictsInsteadOfRefusing(t *testing.T) {
	s := newTestServer(t, Config{MaxFlows: 8, MaxFlowsPerPrefix: 2})
	hello := readHex(t, "rfc9001-a2-crypto-frame.hex")[4:]
	initial := func(i int) []byte { // a valid first Initial with its own 8-byte DCID
		dcid := []byte{0xd0, 0, 0, 0, 0, 0, byte(i >> 8), byte(i)}
		keys, err := newInitialKeys(Version1, dcid)
		if err != nil {
			t.Fatal(err)
		}
		return sealClientInitial(t, keys, dcid, unhex(t, "a0a1a2a3a4a5a6a7"), 0, cryptoFrame(0, hello))
	}

	// One host on many ports keeps only its share.
	for i := range 50 {
		s.track(initial(i), &net.UDPAddr{IP: net.IPv4(203, 0, 113, 9), Port: 40000 + i})
	}
	if n := s.flows.Len(); n != 2 {
		t.Fatalf("one IP holds %d flows, want 2", n)
	}
	// Spoofed sources fill the table; a visitor arriving next is still tracked.
	for i := range 50 {
		s.track(initial(1000+i), &net.UDPAddr{IP: net.IPv4(10, byte(i), 0, 1), Port: 1}) // a /24 each
	}
	visitor := &net.UDPAddr{IP: net.IPv4(198, 51, 100, 7), Port: 50000}
	s.track(initial(5000), visitor)
	f := flowOf(s, visitor.String())
	if f == nil || !metaOf(f).Complete || metaOf(f).SNI != "example.com" {
		t.Fatal("visitor's first flight not tracked once the table was full")
	}
	if s.flows.Len() != 8 {
		t.Fatalf("table holds %d flows, want its capacity 8", s.flows.Len())
	}
}

// craftedInitial is a valid first Initial with its own 8-byte DCID, carrying the RFC 9001
// ClientHello: what anyone can build, since Initial keys come from a public salt and the DCID.
func craftedInitial(t *testing.T, i int) []byte {
	t.Helper()
	hello := readHex(t, "rfc9001-a2-crypto-frame.hex")[4:]
	dcid := []byte{0xd1, 0, 0, 0, byte(i >> 24), byte(i >> 16), byte(i >> 8), byte(i)}
	keys, err := newInitialKeys(Version1, dcid)
	if err != nil {
		t.Fatal(err)
	}
	return sealClientInitial(t, keys, dcid, unhex(t, "a0a1a2a3a4a5a6a7"), 0, cryptoFrame(0, hello))
}

// Limits count a client's network, not its address: an IPv6 host may hold a whole /48 and can
// rotate addresses inside it, and an IPv4 /24 is commonly one operator's.
func TestFlowLimitsCountPrefixes(t *testing.T) {
	s := newTestServer(t, Config{MaxFlows: 1000, MaxFlowsPerPrefix: 4})
	for i := range 100 {
		v6 := net.IP{0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, byte(i), 0, 0, 0, 0, 0, 0, byte(i >> 8), byte(i)}
		s.track(craftedInitial(t, i), &net.UDPAddr{IP: v6, Port: 443})
		s.track(craftedInitial(t, 1000+i), &net.UDPAddr{IP: net.IPv4(203, 0, 113, byte(i)), Port: 443})
	}
	if n := s.flows.Len(); n != 8 {
		t.Fatalf("one /48 and one /24 hold %d flows, want 4 each", n)
	}
}

// Once quic-go has created a connection, its first flight is pinned: a flood of crafted
// Initials (rotated or spoofed sources) can no longer push it out before the front server claims
// it. The pin ends with the connection's context.
func TestPinnedFlowSurvivesFlood(t *testing.T) {
	s := newTestServer(t, Config{MaxFlows: 16, MaxFlowsPerPrefix: 2})
	visitor := &net.UDPAddr{IP: net.IPv4(198, 51, 100, 7), Port: 50000}
	s.track(craftedInitial(t, 1), visitor)
	ctx, cancel := context.WithCancel(context.Background())
	if _, err := s.pinFlow(ctx, &quic.ClientInfo{RemoteAddr: visitor}); err != nil {
		t.Fatal(err)
	}
	for i := range 5000 {
		s.track(craftedInitial(t, 10+i), &net.UDPAddr{IP: net.IPv4(10, byte(i>>8), byte(i), 1), Port: 1})
	}
	s.mu.Lock()
	f, pinned := s.pinned.Get(visitor.String())
	s.mu.Unlock()
	if !pinned || !metaOf(f).Complete {
		t.Fatal("the visitor's first flight was pushed out by the flood")
	}
	cancel()
	deadline := time.Now().Add(2 * time.Second)
	for {
		s.mu.Lock()
		_, still := s.pinned.Get(visitor.String())
		s.mu.Unlock()
		if !still {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("pin outlived its connection's context")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Under pressure quic-go makes new clients prove their address with a Retry first. The client's
// answer to the Retry addresses the Retry's short connection ID with new keys; the capture follows
// it and still records the whole ClientHello.
func TestServeHTTP3UnderPressure(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	cert, pool := selfSigned(t)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	})
	s, err := New(Config{Instance: "h3", MaxFlows: 8}, rec, &tls.Config{Certificates: []tls.Certificate{cert}}, handler)
	if err != nil {
		t.Fatal(err)
	}
	for i := range 6 { // more than half the table: crowded
		s.track(craftedInitial(t, 100+i), &net.UDPAddr{IP: net.IPv4(10, byte(i), 0, 1), Port: 1})
	}
	if !s.crowded(nil) {
		t.Fatal("table not crowded")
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
	resp, err := (&http.Client{Transport: tr, Timeout: 5 * time.Second}).Get("https://" + udp.LocalAddr().String() + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	conns := rec.Conns()
	if len(conns) != 1 || len(initials(conns[0])) != 1 {
		t.Fatalf("connections %+v", conns)
	}
	var m Initial
	if err := json.Unmarshal(initials(conns[0])[0].Meta, &m); err != nil {
		t.Fatal(err)
	}
	if !m.Complete || len(m.ALPN) == 0 || m.ALPN[0] != "h3" {
		t.Fatalf("capture after a Retry: %+v", m)
	}
	if len(m.Packets) == 0 || m.Packets[0].TokenLength == 0 {
		t.Fatalf("the captured first flight is not the answer to a Retry: %+v", m.Packets)
	}
}
