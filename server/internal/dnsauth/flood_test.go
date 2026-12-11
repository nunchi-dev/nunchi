package dnsauth

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/miekg/dns"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// scriptedConn is a UDP socket whose datagrams come from the addresses that the test names.
type scriptedConn struct {
	in     chan scripted
	closed chan struct{}
	once   sync.Once
	mu     sync.Mutex
	sent   map[string][][]byte // answers by address
}

type scripted struct {
	b    []byte
	from string
}

func newScriptedConn() *scriptedConn {
	return &scriptedConn{in: make(chan scripted), closed: make(chan struct{}), sent: map[string][][]byte{}}
}

func (c *scriptedConn) ReadFrom(p []byte) (int, net.Addr, error) {
	select {
	case d := <-c.in:
		return copy(p, d.b), net.UDPAddrFromAddrPort(netip.MustParseAddrPort(d.from)), nil
	case <-c.closed:
		return 0, nil, net.ErrClosed
	}
}

func (c *scriptedConn) WriteTo(p []byte, to net.Addr) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sent[to.String()] = append(c.sent[to.String()], append([]byte(nil), p...))
	return len(p), nil
}

func (c *scriptedConn) answers(to string) [][]byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sent[to]
}

func (c *scriptedConn) Close() error { c.once.Do(func() { close(c.closed) }); return nil }
func (c *scriptedConn) LocalAddr() net.Addr {
	return &net.UDPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 53}
}
func (c *scriptedConn) SetDeadline(time.Time) error      { return nil }
func (c *scriptedConn) SetReadDeadline(time.Time) error  { return nil }
func (c *scriptedConn) SetWriteDeadline(time.Time) error { return nil }

func (c *scriptedConn) ask(t *testing.T, from string, m *dns.Msg) (size int) {
	t.Helper()
	b, err := m.Pack()
	if err != nil {
		t.Fatal(err)
	}
	select {
	case c.in <- scripted{b: b, from: from}:
	case <-time.After(5 * time.Second):
		t.Fatal("the server does not read")
	}
	return len(b)
}

// serveScripted serves the zone on a scripted socket.
func serveScripted(t *testing.T, cfg Config, rec *probe.MemoryRecorder) (*Server, *scriptedConn) {
	t.Helper()
	cfg.Zone, cfg.Key, cfg.A = zone, testKey, []netip.Addr{netip.MustParseAddr("10.77.0.10")}
	srv, err := New(cfg, rec)
	if err != nil {
		t.Fatal(err)
	}
	pc := newScriptedConn()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx, pc, nil) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	return srv, pc
}

// Past its share a network gets truncated answers, then none, and other networks are answered as
// before. A truncated answer is no longer than its query, so a flood with a network's forged
// addresses is not amplified, and a resolver there still gets its answer, over TCP.
func TestOneNetworkCannotFloodTheZone(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	const nonce = "n_00000000000000000000000000000001"
	rec.AddNonce(nonce, "sid")
	srv, pc := serveScripted(t, Config{MaxPerNetwork: 10}, rec)
	host, _ := srv.ProbeHost(nonce)
	const flooder, other = "203.0.113.9:5353", "198.51.100.7:5353"
	sizes := map[uint16]int{} // of the queries, by type
	for i := range 100 {
		m := new(dns.Msg)
		m.SetQuestion(zone+".", dns.TypeSOA)
		if i%2 == 1 {
			m.SetQuestion(dns.Fqdn(host), dns.TypeA) // a probe name, which costs the store a lookup
			withECS(m)
		} else {
			padded(200)(m) // its answer is no longer
		}
		sizes[m.Question[0].Qtype] = pc.ask(t, flooder, m)
	}
	m := new(dns.Msg)
	m.SetQuestion(zone+".", dns.TypeSOA)
	pc.ask(t, other, m)
	var got [][]byte
	for deadline := time.Now().Add(5 * time.Second); len(got) < 40 && time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		got = pc.answers(flooder) // those to probe names come from the workers
	}
	if len(got) != 10*truncateFactor {
		t.Fatalf("100 queries of one network got %d answers, want %d", len(got), 10*truncateFactor)
	}
	whole := 0
	for _, b := range got {
		r := new(dns.Msg)
		if err := r.Unpack(b); err != nil {
			t.Fatal(err)
		}
		if !r.Truncated {
			whole++
		} else if size := sizes[r.Question[0].Qtype]; len(r.Answer)+len(r.Ns) != 0 || len(b) > size {
			t.Errorf("a truncated answer of %d bytes to a query of %d: %v", len(b), size, r)
		}
	}
	if whole != 10 {
		t.Errorf("%d whole answers, want 10", whole)
	}
	if n := len(pc.answers(other)); n != 1 {
		t.Errorf("another network got %d answers", n)
	}
	queries := 0
	for _, o := range rec.ByNonce(nonce) {
		if strings.Contains(string(o.Data), `"type":"query"`) {
			queries++
		}
	}
	if queries > 5 {
		t.Errorf("%d queries recorded: one that gets a truncated answer is asked again over TCP", queries)
	}
}

// A minute later, the network has its share again.
func TestTheShareOfANetworkComesBack(t *testing.T) {
	clock := &shiftedClock{}
	_, pc := serveScripted(t, Config{MaxPerNetwork: 2, Now: clock.now}, probe.NewMemoryRecorder())
	m := new(dns.Msg)
	m.SetQuestion(zone+".", dns.TypeSOA)
	padded(200)(m) // its answer is no longer
	for range 20 {
		pc.ask(t, "203.0.113.9:5353", m)
	}
	pc.ask(t, "198.51.100.7:5353", m) // what came before is answered
	clock.pass(time.Minute)
	pc.ask(t, "203.0.113.9:5353", m)
	pc.ask(t, "198.51.100.7:5353", m) // what came before is answered
	got := pc.answers("203.0.113.9:5353")
	if len(got) != 2*truncateFactor+1 {
		t.Fatalf("%d answers", len(got))
	}
	r := new(dns.Msg)
	if err := r.Unpack(got[len(got)-1]); err != nil || r.Truncated {
		t.Fatalf("the first answer of a new minute: %v %v", r, err)
	}
}

type shiftedClock struct {
	mu sync.Mutex
	by time.Duration
}

func (c *shiftedClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return time.Unix(6000, 0).Add(c.by)
}

func (c *shiftedClock) pass(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.by += d
}

// The server answers for its zone alone and asks nobody else: it refuses any other name, says
// that recursion is not available, and no answer is longer than its query.
func TestTheServerIsNoOpenResolver(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	_, pc := serveScripted(t, Config{Static: map[string][]netip.Addr{"@": {netip.MustParseAddr("10.77.0.10")}}}, rec)
	const from = "203.0.113.9:5353"
	for _, name := range []string{"example.com.", ".", "nunchi.test.", "localhost.", "x" + zone + ".", "version.bind."} {
		for _, qtype := range []uint16{dns.TypeA, dns.TypeANY, dns.TypeTXT, dns.TypeAXFR} {
			m := new(dns.Msg)
			m.SetQuestion(name, qtype)
			m.RecursionDesired = true
			before := len(pc.answers(from))
			size := pc.ask(t, from, m)
			r := lastAnswer(t, pc, from, before)
			if r.Rcode != dns.RcodeRefused || r.RecursionAvailable || len(r.Answer)+len(r.Ns)+len(r.Extra) != 0 {
				t.Errorf("%s %s: %v", name, dns.TypeToString[qtype], r)
			}
			if n := len(pc.answers(from)[before]); n > size {
				t.Errorf("%s: an answer of %d bytes to a query of %d", name, n, size)
			}
		}
	}
	for _, qtype := range []uint16{dns.TypeANY, dns.TypeNS, dns.TypeSOA, dns.TypeTXT, dns.TypeAXFR, dns.TypeDNSKEY} {
		for _, name := range []string{zone + ".", "r." + zone + ".", "nothing." + zone + "."} {
			m := new(dns.Msg)
			m.SetQuestion(name, qtype)
			m.RecursionDesired = true
			before := len(pc.answers(from))
			size := pc.ask(t, from, m)
			r := lastAnswer(t, pc, from, before)
			if r.RecursionAvailable {
				t.Errorf("%s: recursion is available", name)
			}
			if n := len(pc.answers(from)[before]); n > size {
				t.Errorf("%s %s: an answer of %d bytes to a query of %d", name, dns.TypeToString[qtype], n, size)
			}
		}
	}
}

func lastAnswer(t *testing.T, pc *scriptedConn, to string, before int) *dns.Msg {
	t.Helper()
	var got [][]byte
	for deadline := time.Now().Add(5 * time.Second); len(got) <= before && time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		got = pc.answers(to)
	}
	if len(got) <= before {
		t.Fatal("no answer")
	}
	r := new(dns.Msg)
	if err := r.Unpack(got[before]); err != nil {
		t.Fatal(err)
	}
	return r
}

// One network holds its share of the TCP connections, so that the others find one free.
func TestTCPConnectionsOfOneNetwork(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv, _ := serve(t, Config{MaxTCPConns: 24}, probe.NewMemoryRecorder(), ln) // an eighth is 3
	soa := new(dns.Msg)
	soa.SetQuestion(zone+".", dns.TypeSOA)
	for range 3 {
		c, err := (&dns.Client{Net: "tcp", Timeout: 2 * time.Second}).Dial(ln.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		if err := c.WriteMsg(soa); err != nil {
			t.Fatal(err)
		}
		if _, err := c.ReadMsg(); err != nil {
			t.Fatal(err)
		}
	}
	extra, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer extra.Close()
	_ = extra.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := extra.Read(make([]byte, 1)); err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("a fourth connection is not closed at once: %v", err)
	}
	if n := len(srv.slots); n != 3 {
		t.Fatalf("%d of the slots are taken", n)
	}
}

// An idle TCP connection does not hold up the shutdown.
func TestShutdownClosesTCPConnections(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Config{Zone: zone, Key: testKey}, probe.NewMemoryRecorder())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx, nil, ln) }()
	c, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	for deadline := time.Now().Add(5 * time.Second); len(srv.slots) == 0 && time.Now().Before(deadline); time.Sleep(time.Millisecond) {
	}
	start := time.Now()
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the shutdown waits for an idle connection")
	}
	t.Logf("shut down in %v", time.Since(start))
}

// The queries of one network do not fill the queue of the workers that all networks share.
func TestOneNetworkDoesNotFillTheWorkersQueue(t *testing.T) {
	rec := &slowRecorder{MemoryRecorder: probe.NewMemoryRecorder(), delay: 200 * time.Millisecond}
	srv, err := New(Config{Zone: zone, Key: testKey, Workers: 1, A: []netip.Addr{netip.MustParseAddr("10.77.0.10")}}, rec)
	if err != nil {
		t.Fatal(err)
	}
	pc := newScriptedConn()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx, pc, nil) }()
	ask := func(from string, i int) {
		m := new(dns.Msg)
		m.SetQuestion(dns.Fqdn(probeLabelOf(t, srv, i)), dns.TypeA)
		pc.ask(t, from, m)
	}
	for i := range 40 {
		ask("203.0.113.9:5353", i) // each name is new to the gate, so each costs a lookup
	}
	soa := new(dns.Msg)
	soa.SetQuestion(zone+".", dns.TypeSOA)
	pc.ask(t, "192.0.2.9:5353", soa) // what came before is in the queue, or dropped
	before, _ := srv.Dropped()
	if before < 30 {
		t.Errorf("%d of 40 queries were dropped: one network holds more than its share of the queue", before)
	}
	ask("198.51.100.7:5353", 1000)
	pc.ask(t, "192.0.2.9:5353", soa)
	if after, _ := srv.Dropped(); after != before {
		t.Error("the query of another network finds no place in the queue")
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func probeLabelOf(t *testing.T, srv *Server, i int) string {
	t.Helper()
	host, ok := srv.ProbeHost("n_" + strings.Repeat("0", 28) + string([]byte{byte('a' + i/26/26%26), byte('a' + i/26%26), byte('a' + i%26), 'z'}))
	if !ok {
		t.Fatal("no probe host")
	}
	return host
}

func TestProbeURLPortAndHosts(t *testing.T) {
	const nonce = "n_00000000000000000000000000000001"
	for port, want := range map[int]string{0: ".r." + zone + "/r.gif", 443: ".r." + zone + "/r.gif", 8443: ".r." + zone + ":8443/r.gif"} {
		srv, err := New(Config{Zone: zone, Key: testKey, FetchPort: port}, probe.NewMemoryRecorder())
		if err != nil {
			t.Fatal(err)
		}
		if u, ok := srv.ProbeURL(nonce); !ok || !strings.HasPrefix(u, "https://n-") || !strings.Contains(u, want+"?t=") {
			t.Errorf("port %d: %s", port, u)
		}
		host, _ := srv.ProbeHost(nonce)
		for name, is := range map[string]bool{
			host: true, strings.ToUpper(host): true, host + ".": true, "a." + host: true, "r." + zone: true,
			zone: false, "www." + zone: false, "x-r." + zone: false, "example.com": false, "": false, "127.0.0.1": false,
		} {
			if srv.IsProbeHost(name) != is {
				t.Errorf("IsProbeHost(%q) = %v", name, !is)
			}
		}
	}
}

// DNS needs UDP and TCP on one port. A fixed port whose TCP side is taken is an error; port 0
// gets a pair that is free on both.
func TestListen(t *testing.T) {
	pc, ln, err := Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	defer ln.Close()
	if pc.LocalAddr().(*net.UDPAddr).Port != ln.Addr().(*net.TCPAddr).Port {
		t.Fatalf("UDP %s and TCP %s differ", pc.LocalAddr(), ln.Addr())
	}
	taken, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer taken.Close()
	if _, _, err := Listen(taken.Addr().String()); err == nil {
		t.Fatal("bound DNS on a port whose TCP side is taken")
	}
}
