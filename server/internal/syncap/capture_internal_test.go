package syncap

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/syncap/syntest"
)

// fakeSource is a capture socket whose reads the test feeds. A read with nothing queued times out
// after a millisecond, as one on the packet socket does after 500 ms.
type fakeSource struct {
	reads  chan fakeRead
	closed chan struct{}
	once   sync.Once
}

type fakeRead struct {
	pkt  []byte
	info packetInfo
	err  error
}

func newFakeSource() *fakeSource {
	return &fakeSource{reads: make(chan fakeRead, 16), closed: make(chan struct{})}
}

func (s *fakeSource) read(buf []byte) (packetInfo, error) {
	select {
	case r := <-s.reads:
		if r.err != nil {
			return packetInfo{}, r.err
		}
		r.info.n = copy(buf, r.pkt)
		return r.info, nil
	case <-time.After(time.Millisecond):
		return packetInfo{}, errTimeout
	}
}

func (s *fakeSource) close() error {
	s.once.Do(func() { close(s.closed) })
	return nil
}

type openResult struct {
	src source
	err error
}

// startCapture runs a capturer configured by cfg whose sockets are the results the test sends on
// opens; the first one must be queued already. The host's only address is testServer's. Each
// setup function then changes the capturer before Run starts. It returns the capturer and a
// function that stops it, which also runs when the test ends.
func startCapture(t *testing.T, cfg Config, opens chan openResult, setup ...func(*Capturer)) (*Capturer, func()) {
	t.Helper()
	c, err := openWith(cfg, func(Config) (source, error) {
		r := <-opens
		return r.src, r.err
	})
	if err != nil {
		t.Fatal(err)
	}
	c.minBackoff, c.maxBackoff = time.Millisecond, time.Millisecond
	c.hostAddrs = func() ([]netip.Addr, error) { return []netip.Addr{testServer.Addr()}, nil }
	for _, f := range setup {
		f(c)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- c.Run(ctx) }()
	var once sync.Once
	stop := func() {
		once.Do(func() {
			cancel()
			select {
			case err := <-done:
				if err != nil {
					t.Errorf("Run: %v", err)
				}
			case <-time.After(5 * time.Second):
				t.Error("Run did not return after its context ended")
			}
		})
	}
	t.Cleanup(stop)
	return c, stop
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !cond(); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

func waitClosed(t *testing.T, what string, c <-chan struct{}) {
	t.Helper()
	select {
	case <-c:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
	}
}

var testServer = netip.MustParseAddrPort("198.51.100.1:443")

func testClient(port uint16) netip.AddrPort {
	return netip.AddrPortFrom(netip.MustParseAddr("192.0.2.10"), port)
}

func testSYN(port uint16) []byte { return syntest.LinuxSYN(testClient(port), testServer).Bytes() }

func (c *Capturer) isDown() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.down
}

func (t *Table) has(remote netip.AddrPort, local uint16) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.m[keyOf(remote, local)] != nil
}

// lookupNow looks up a connection with a context that would make a waiting Lookup fail the test.
func lookupNow(t *testing.T, c *Capturer, remote netip.AddrPort) []Packet {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	start := time.Now()
	pkts := c.Lookup(ctx, remote, testServer)
	if d := time.Since(start); d > 2*time.Second {
		t.Errorf("Lookup(%v) waited %v", remote, d)
	}
	return pkts
}

// TestRunReopensAfterReadError covers a socket that fails (ENETDOWN once the interface it is bound
// to goes down): Run keeps capturing on a new socket, and Lookup does not wait while there is none.
func TestRunReopensAfterReadError(t *testing.T) {
	first, second := newFakeSource(), newFakeSource()
	opens := make(chan openResult, 4)
	opens <- openResult{src: first}
	c, stop := startCapture(t, Config{}, opens)

	// A connection whose SYN was not read yet waits for it.
	waiting := make(chan []Packet, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		waiting <- c.Lookup(ctx, testClient(1000), testServer)
	}()
	waitFor(t, "the waiting lookup", func() bool { return c.table.has(testClient(1000), 443) })
	first.reads <- fakeRead{pkt: testSYN(1001)}
	waitFor(t, "the SYN from port 1001", func() bool { return c.table.has(testClient(1001), 443) })

	// The socket fails: the waiting lookup returns, and Run closes the socket.
	first.reads <- fakeRead{err: errors.New("network is down")}
	select {
	case pkts := <-waiting:
		if pkts != nil {
			t.Errorf("waiting lookup = %+v", pkts)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the waiting lookup still waits after the socket failed")
	}
	waitClosed(t, "the failed socket to be closed", first.closed)

	// While Run has no socket (its reopen waits on opens), lookups return at once, with the SYNs
	// captured before.
	if !c.isDown() {
		t.Error("capture not marked down")
	}
	if pkts := lookupNow(t, c, testClient(1002)); pkts != nil {
		t.Errorf("lookup without a SYN = %+v", pkts)
	}
	if pkts := lookupNow(t, c, testClient(1001)); len(pkts) != 1 {
		t.Errorf("lookup of a SYN captured before the failure = %+v", pkts)
	}

	// A failed attempt to reopen is retried; then capture resumes and lookups wait again.
	opens <- openResult{err: errors.New("no such network interface")}
	opens <- openResult{src: second}
	waitFor(t, "capture to resume", func() bool { return !c.isDown() })
	got := make(chan []Packet, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		got <- c.Lookup(ctx, testClient(1003), testServer)
	}()
	waitFor(t, "the lookup to wait", func() bool { return c.table.has(testClient(1003), 443) })
	second.reads <- fakeRead{pkt: testSYN(1003)}
	select {
	case pkts := <-got:
		if len(pkts) != 1 {
			t.Errorf("lookup after the reopen = %+v", pkts)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the SYN read from the new socket did not reach the waiting lookup")
	}

	// Once Run has returned, lookups do not wait either.
	stop()
	waitClosed(t, "the second socket to be closed", second.closed)
	if pkts := lookupNow(t, c, testClient(1004)); pkts != nil {
		t.Errorf("lookup after Run returned = %+v", pkts)
	}
}

func TestCloseStopsReopening(t *testing.T) {
	src := newFakeSource()
	opens := make(chan openResult, 1)
	opens <- openResult{src: src}
	c, err := openWith(Config{}, func(Config) (source, error) {
		r := <-opens
		return r.src, r.err
	})
	if err != nil {
		t.Fatal(err)
	}
	c.minBackoff, c.maxBackoff = time.Hour, time.Hour
	done := make(chan error, 1)
	go func() { done <- c.Run(context.Background()) }()
	src.reads <- fakeRead{err: errors.New("network is down")}
	waitFor(t, "capture to go down", c.isDown)
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("Run: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run still waits to reopen the socket after Close")
	}
	if pkts := lookupNow(t, c, testClient(1000)); pkts != nil {
		t.Errorf("lookup after Close = %+v", pkts)
	}
}

func TestKeepsType(t *testing.T) {
	for _, tc := range []struct {
		bound bool
		kept  []uint8
	}{
		{false, []uint8{packetHost}},
		{true, []uint8{packetHost, packetOtherHost}},
	} {
		for pkttype := range uint8(8) {
			if got, want := keepsType(pkttype, tc.bound), slices.Contains(tc.kept, pkttype); got != want {
				t.Errorf("keepsType(%d, bound %v) = %v, want %v", pkttype, tc.bound, got, want)
			}
		}
	}
}

// TestRunKeepsTypesByBinding feeds the same SYNs, one of each packet type, to a capture bound to
// no interface and to one bound to eth0. Both keep the SYN addressed to this host and drop the
// broadcast, multicast and outgoing ones. Only the bound one keeps the SYN addressed to another
// host, which is sent to the host's address: that is how eth0 shows a SYN sent to the MAC address
// of a bridge, macvlan or VLAN above it, whose copy on that upper device, addressed to this host,
// only an unbound socket sees.
func TestRunKeepsTypesByBinding(t *testing.T) {
	types := []uint8{packetHost, packetBroadcast, packetMulticast, packetOtherHost, packetOutgoing}
	for _, tc := range []struct {
		name  string
		iface string
		kept  []uint8
	}{
		{"unbound", "", []uint8{packetHost}},
		{"bound", "eth0", []uint8{packetHost, packetOtherHost}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			src := newFakeSource()
			opens := make(chan openResult, 1)
			opens <- openResult{src: src}
			c, _ := startCapture(t, Config{Interface: tc.iface}, opens)
			for _, pkttype := range types {
				src.reads <- fakeRead{pkt: testSYN(1000 + uint16(pkttype)), info: packetInfo{pkttype: pkttype}}
			}
			src.reads <- fakeRead{pkt: testSYN(2000), info: packetInfo{pkttype: packetHost}} // the last packet
			waitFor(t, "the last SYN", func() bool { return c.table.has(testClient(2000), 443) })
			for _, pkttype := range types {
				got, want := c.table.has(testClient(1000+uint16(pkttype)), 443), slices.Contains(tc.kept, pkttype)
				if got != want {
					t.Errorf("SYN of packet type %d kept: %v, want %v", pkttype, got, want)
				}
			}
		})
	}
}

// syncBuffer is a bytes.Buffer that Run's goroutine writes logs to while the test reads them.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// TestRunWarnsWhenBoundCaptureKeepsNone feeds a capture twice dropsBeforeWarning SYNs that it
// drops. Bound to one interface, it warns once when they are multicast ones, as an interface that
// clients do not connect through may show. It does not warn when it is bound to none or kept a
// SYN first, nor for the host's own outgoing SYNs to a watched port on another host or for SYNs to
// other hosts, which the interface that clients connect through shows as well.
func TestRunWarnsWhenBoundCaptureKeepsNone(t *testing.T) {
	client, server, guest := testClient(0).Addr(), testServer.Addr(), testGuest.Addr()
	remote := netip.MustParseAddr("203.0.113.80") // a server that this host connects to
	for _, tc := range []struct {
		name      string
		iface     string
		keepFirst bool       // a SYN addressed to this host comes first
		pkttype   uint8      // of the SYNs that the capture drops
		from, to  netip.Addr // their source and destination
		warns     bool
	}{
		{"bound", "eth1", false, packetMulticast, client, server, true},
		{"unbound", "", false, packetMulticast, client, server, false},
		{"bound after keeping a SYN", "eth1", true, packetMulticast, client, server, false},
		{"bound, the host's own SYNs", "eth1", false, packetOutgoing, server, remote, false},
		{"bound, SYNs to another host", "eth1", false, packetOtherHost, client, guest, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var logs syncBuffer
			src := newFakeSource()
			opens := make(chan openResult, 1)
			opens <- openResult{src: src}
			c, _ := startCapture(t, Config{Interface: tc.iface, Logger: slog.New(slog.NewTextHandler(&logs, nil))}, opens)
			if tc.keepFirst {
				src.reads <- fakeRead{pkt: testSYN(999), info: packetInfo{pkttype: packetHost}}
			}
			for i := range 2 * dropsBeforeWarning {
				syn := syntest.LinuxSYN(netip.AddrPortFrom(tc.from, uint16(1000+i)), netip.AddrPortFrom(tc.to, 443))
				src.reads <- fakeRead{pkt: syn.Bytes(), info: packetInfo{pkttype: tc.pkttype}}
			}
			src.reads <- fakeRead{pkt: testSYN(3000), info: packetInfo{pkttype: packetHost}} // the last packet
			waitFor(t, "the last SYN", func() bool { return c.table.has(testClient(3000), 443) })
			out := logs.String()
			want := 0
			if tc.warns {
				want = 1
			}
			if n := strings.Count(out, "level=WARN"); n != want {
				t.Fatalf("%d warnings, want %d; logs:\n%s", n, want, out)
			}
			counts := fmt.Sprintf("interface=eth1 read=%d broadcast=0 multicast=%[1]d", dropsBeforeWarning)
			if tc.warns && !strings.Contains(out, counts) {
				t.Errorf("warning without %q: %s", counts, out)
			}
		})
	}
}

// testGuest is a guest behind a bridge port of the host, whose address is testServer's.
var testGuest = netip.MustParseAddrPort("198.51.100.5:443")

// otherHostSYN is a SYN from testClient(port) to dst that the kernel marked as addressed to
// another host.
func otherHostSYN(port uint16, dst netip.AddrPort) fakeRead {
	return fakeRead{pkt: syntest.LinuxSYN(testClient(port), dst).Bytes(), info: packetInfo{pkttype: packetOtherHost}}
}

// TestRunBoundKeepsOtherHostsApart feeds a capture bound to eth0 what a bridge port in
// promiscuous mode shows when clients behind one NAT address and port connect to port 443 on a
// guest behind the bridge and on the server: first maxPacketsPerKey SYNs to the guest, which the
// kernel marks as addressed to another host, then one to the server. Lookup returns the server's
// SYN alone.
func TestRunBoundKeepsOtherHostsApart(t *testing.T) {
	src := newFakeSource()
	opens := make(chan openResult, 1)
	opens <- openResult{src: src}
	c, _ := startCapture(t, Config{Interface: "eth0"}, opens)

	at := time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)
	for i := range maxPacketsPerKey {
		r := otherHostSYN(1000, testGuest)
		r.info.at = at.Add(time.Duration(i) * time.Second) // not copies of one another
		src.reads <- r
	}
	src.reads <- fakeRead{pkt: testSYN(1000), info: packetInfo{pkttype: packetHost, at: at.Add(time.Minute)}}
	src.reads <- fakeRead{pkt: testSYN(2000), info: packetInfo{pkttype: packetHost}} // the last packet
	waitFor(t, "the last SYN", func() bool { return c.table.has(testClient(2000), 443) })
	pkts := lookupNow(t, c, testClient(1000))
	if len(pkts) != 1 {
		t.Fatalf("Lookup returned %d SYNs, want the server's alone", len(pkts))
	}
	if s, err := ParseSYN(pkts[0].Data); err != nil || s.Dst != testServer.Addr() {
		t.Errorf("Lookup returned %+v, %v; want the SYN to %v", s, err, testServer)
	}
}

// TestLookupFindsSYNsToUnheldAddresses: a host also accepts connections to addresses that none of
// its interfaces holds, so a capture bound to a lower device keeps the SYNs to them
// (server-tcp-interfaces-r4-1). Lookup returns such a SYN at once when it was sent to the address
// the connection was accepted on (a local route), and otherwise only after a wait that brought no
// other (DNAT: the SYN names the address before the translation).
func TestLookupFindsSYNsToUnheldAddresses(t *testing.T) {
	src := newFakeSource()
	opens := make(chan openResult, 1)
	opens <- openResult{src: src}
	c, _ := startCapture(t, Config{Interface: "eth0"}, opens)
	anyIP := netip.MustParseAddrPort("10.9.9.7:443")
	at := time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)
	for i, r := range []fakeRead{
		otherHostSYN(1000, anyIP), otherHostSYN(1000, testGuest), // the same client to both
		otherHostSYN(1001, testGuest), otherHostSYN(1001, anyIP), otherHostSYN(1001, anyIP),
		otherHostSYN(1002, testGuest),
		{pkt: testSYN(2000), info: packetInfo{pkttype: packetHost}}, // the last packet
	} {
		r.info.at = at.Add(time.Duration(i) * time.Second)
		src.reads <- r
	}
	waitFor(t, "the last SYN", func() bool { return c.table.has(testClient(2000), 443) })
	dsts := func(pkts []Packet) (out []netip.Addr) {
		for _, p := range pkts {
			s, err := ParseSYN(p.Data)
			if err != nil {
				t.Fatal(err)
			}
			out = append(out, s.Dst)
		}
		return out
	}
	soon := func(port uint16, local netip.AddrPort) ([]netip.Addr, time.Duration) {
		ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
		defer cancel()
		start := time.Now()
		return dsts(c.Lookup(ctx, testClient(port), local)), time.Since(start)
	}
	if got, d := soon(1000, anyIP); !slices.Equal(got, []netip.Addr{anyIP.Addr()}) || d > 300*time.Millisecond {
		t.Errorf("accepted on an unheld address: SYNs to %v after %v", got, d)
	}
	// Behind DNAT: accepted on the server's own address, and the client's last SYNs are taken.
	if got, d := soon(1001, testServer); !slices.Equal(got, []netip.Addr{anyIP.Addr(), anyIP.Addr()}) || d < 390*time.Millisecond {
		t.Errorf("accepted behind DNAT: SYNs to %v after %v", got, d)
	}
	// The server's own SYN, read while Lookup waits, is preferred to another host's.
	go func() {
		time.Sleep(20 * time.Millisecond)
		src.reads <- fakeRead{pkt: testSYN(1002), info: packetInfo{pkttype: packetHost}}
	}()
	if got := dsts(lookupNow(t, c, testClient(1002))); !slices.Equal(got, []netip.Addr{testServer.Addr()}) {
		t.Errorf("with the server's own SYN: SYNs to %v", got)
	}
}

// TestLookupKeepsSYNsWithDataToUnheldAddresses: the table keeps every SYN after the first as its
// headers, whose length field still counts the data. Lookup finds such SYNs by the destination
// that the table noted (server-tcp-interfaces-r5-1).
func TestLookupKeepsSYNsWithDataToUnheldAddresses(t *testing.T) {
	anyIP := netip.MustParseAddrPort("10.9.9.7:443")
	at := time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name  string
		to    []netip.AddrPort // the destinations of the client's SYNs, in order
		local netip.AddrPort   // where the connection was accepted
		want  int
	}{
		{"retransmissions", []netip.AddrPort{anyIP, anyIP, anyIP}, anyIP, 3},
		{"after another host's", []netip.AddrPort{testGuest, anyIP}, anyIP, 1},
		{"behind DNAT", []netip.AddrPort{testGuest, anyIP, anyIP}, testServer, 2},
	} {
		table := newTable(0, 0, 0, func() time.Time { return at })
		c := &Capturer{table: table, live: make(chan struct{})}
		for i, dst := range tc.to {
			syn := syntest.LinuxSYN(testClient(1000), dst)
			syn.Payload = []byte("GET /")
			s, err := ParseSYN(syn.Bytes())
			if err != nil {
				t.Fatal(err)
			}
			table.addOther(Packet{LinkType: LinkTypeRaw, Data: s.Packet, At: at.Add(time.Duration(i) * time.Second)}, s)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		pkts := c.Lookup(ctx, testClient(1000), tc.local)
		cancel()
		if len(pkts) != tc.want {
			t.Errorf("%s: %d SYNs, want %d", tc.name, len(pkts), tc.want)
		}
		for _, p := range pkts {
			if dst := netip.AddrFrom4([4]byte(p.Data[16:20])); dst != anyIP.Addr() {
				t.Errorf("%s: a SYN to %v", tc.name, dst)
			}
		}
		// The first one is whole, though another host's came before it, so that it parses
		// (server-tcp-interfaces-r6-1). The others are cut to their headers.
		for i, p := range pkts {
			s, err := ParseSYN(p.Data)
			if i == 0 && (err != nil || !bytes.HasSuffix(p.Data, []byte("GET /"))) {
				t.Errorf("%s: the first SYN is %+v, %v", tc.name, s, err)
			} else if i > 0 && bytes.HasSuffix(p.Data, []byte("GET /")) {
				t.Errorf("%s: retransmission %d has its payload", tc.name, i)
			}
		}
	}
}

// TestRunListsHostAddressesAgain adds an address to the host after a capture bound to eth0 listed
// the host's addresses. A SYN to it that the kernel marks as addressed to another host is kept
// apart, as one that may be another host's, until the capture lists them again: addrsMaxAge after the last listing, or once it reopened its
// socket.
func TestRunListsHostAddressesAgain(t *testing.T) {
	added := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.9"), testServer.Port())
	for _, tc := range []struct {
		name   string
		maxAge time.Duration
		reopen bool // the socket fails before the last SYN to the added address
	}{
		{"after addrsMaxAge", 0, false},
		{"after a reopen", time.Hour, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			host := []netip.Addr{testServer.Addr()}
			first, second := newFakeSource(), newFakeSource()
			opens := make(chan openResult, 2)
			opens <- openResult{src: first}
			opens <- openResult{src: second}
			c, _ := startCapture(t, Config{Interface: "eth0"}, opens, func(c *Capturer) {
				c.addrsMaxAge = tc.maxAge
				c.hostAddrs = func() ([]netip.Addr, error) {
					mu.Lock()
					defer mu.Unlock()
					return slices.Clone(host), nil
				}
			})
			first.reads <- otherHostSYN(1000, testServer) // the capture lists the host's addresses
			waitFor(t, "the SYN to the server", func() bool { return c.table.has(testClient(1000), 443) })
			mu.Lock()
			host = append(host, added.Addr())
			mu.Unlock()
			src := first
			if tc.reopen {
				first.reads <- otherHostSYN(1001, added) // the last listing is less than addrsMaxAge old
				first.reads <- fakeRead{err: errors.New("network is down")}
				src = second
			}
			src.reads <- otherHostSYN(1002, added)
			src.reads <- fakeRead{pkt: testSYN(2000), info: packetInfo{pkttype: packetHost}} // the last packet
			waitFor(t, "the last SYN", func() bool { return c.table.has(testClient(2000), 443) })
			if c.table.has(testClient(1001), 443) {
				t.Error("SYN to the added address taken for the server's before the capture listed the host's addresses again")
			}
			if !c.table.has(testClient(1002), 443) {
				t.Error("SYN to the added address kept apart after the capture listed the host's addresses again")
			}
		})
	}
}

// TestRunKeepsHostAddressesWhenListingFails makes listing the host's addresses fail after a
// capture bound to eth0 listed them once. The capture warns once and keeps the addresses it
// listed before.
func TestRunKeepsHostAddressesWhenListingFails(t *testing.T) {
	var logs syncBuffer
	var mu sync.Mutex
	var listErr error
	src := newFakeSource()
	opens := make(chan openResult, 1)
	opens <- openResult{src: src}
	cfg := Config{Interface: "eth0", Logger: slog.New(slog.NewTextHandler(&logs, nil))}
	c, _ := startCapture(t, cfg, opens, func(c *Capturer) {
		c.addrsMaxAge = 0
		c.hostAddrs = func() ([]netip.Addr, error) {
			mu.Lock()
			defer mu.Unlock()
			if listErr != nil {
				return nil, listErr
			}
			return []netip.Addr{testServer.Addr()}, nil
		}
	})
	src.reads <- otherHostSYN(1000, testServer)
	waitFor(t, "the SYN to the server", func() bool { return c.table.has(testClient(1000), 443) })
	mu.Lock()
	listErr = errors.New("too many open files")
	mu.Unlock()
	src.reads <- otherHostSYN(1001, testGuest) // listing the host's addresses fails
	src.reads <- otherHostSYN(1002, testGuest) // and fails again
	src.reads <- otherHostSYN(1003, testServer)
	src.reads <- fakeRead{pkt: testSYN(2000), info: packetInfo{pkttype: packetHost}} // the last packet
	waitFor(t, "the last SYN", func() bool { return c.table.has(testClient(2000), 443) })
	if !c.table.has(testClient(1003), 443) {
		t.Error("SYN to the host's address dropped after listing the host's addresses failed")
	}
	if out := logs.String(); strings.Count(out, "level=WARN") != 1 {
		t.Errorf("want one warning; logs:\n%s", out)
	}
}

// TestInterfaceAddrs checks that the host's IPv4 addresses are listed in their 4-byte form, as
// ParseSYN decodes the destination of an IPv4 packet.
func TestInterfaceAddrs(t *testing.T) {
	addrs, err := interfaceAddrs()
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range addrs {
		if !a.IsValid() || a.Is4In6() {
			t.Errorf("host address %v", a)
		}
	}
}

// TestRunKeepsOneCopyOfEachSYN feeds Run what a packet socket bound to no interface reads on a
// host with a bond: each frame twice, once per device, with the same kernel receive time.
func TestRunKeepsOneCopyOfEachSYN(t *testing.T) {
	src := newFakeSource()
	opens := make(chan openResult, 1)
	opens <- openResult{src: src}
	c, _ := startCapture(t, Config{}, opens)

	at := time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC)
	retrans := syntest.LinuxSYN(testClient(1000), testServer)
	retrans.IPID++
	retrans.Options = syntest.Opts(syntest.MSS(1460), syntest.SACKOK(), syntest.TS(0x0012d687+1000, 0), syntest.NOP(), syntest.WS(7))
	host := func(pkt []byte, at time.Time) fakeRead {
		return fakeRead{pkt: pkt, info: packetInfo{pkttype: packetHost, at: at}}
	}
	for _, r := range []fakeRead{
		host(testSYN(1000), at), // on the slave
		host(testSYN(1000), at), // and on the bond
		{pkt: testSYN(1001), info: packetInfo{pkttype: packetOtherHost, at: at}},
		{pkt: testSYN(1002), info: packetInfo{pkttype: packetBroadcast, at: at}},
		{pkt: testSYN(1003), info: packetInfo{pkttype: packetMulticast, at: at}},
		{pkt: testSYN(1004), info: packetInfo{pkttype: packetOutgoing, at: at}},
		host(retrans.Bytes(), at.Add(time.Second)), // a retransmission
		host(retrans.Bytes(), at.Add(time.Second)),
		host(testSYN(1005), time.Time{}), // no kernel receive time; the last packet
	} {
		src.reads <- r
	}
	waitFor(t, "the last SYN", func() bool { return c.table.has(testClient(1005), 443) })
	if n := c.table.Len(); n != 2 {
		t.Errorf("table holds %d entries, want 2 (ports 1000 and 1005)", n)
	}
	pkts := lookupNow(t, c, testClient(1000))
	if len(pkts) != 2 || !pkts[0].At.Equal(at) || !pkts[1].At.Equal(at.Add(time.Second)) {
		t.Fatalf("SYNs of port 1000 = %+v", pkts)
	}
	if s, err := ParseSYN(pkts[1].Data); err != nil || s.IPID != retrans.IPID {
		t.Errorf("retransmission = %+v, %v", s, err)
	}
	pkts = lookupNow(t, c, testClient(1005))
	if len(pkts) != 1 || time.Since(pkts[0].At).Abs() > time.Minute {
		t.Errorf("SYN without a kernel receive time = %+v", pkts)
	}
}
