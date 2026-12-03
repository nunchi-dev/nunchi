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
// opens; the first one must be queued already. It returns the capturer and a function that stops
// it, which also runs when the test ends.
func startCapture(t *testing.T, cfg Config, opens chan openResult) (*Capturer, func()) {
	t.Helper()
	c, err := openWith(cfg, func(Config) (source, error) {
		r := <-opens
		return r.src, r.err
	})
	if err != nil {
		t.Fatal(err)
	}
	c.minBackoff, c.maxBackoff = time.Millisecond, time.Millisecond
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
	pkts := c.Lookup(ctx, remote, testServer.Port())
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
		waiting <- c.Lookup(ctx, testClient(1000), 443)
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
		got <- c.Lookup(ctx, testClient(1003), 443)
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
// host: that is how eth0 shows a SYN sent to the MAC address of a bridge, macvlan or VLAN above
// it, whose copy on that upper device, addressed to this host, only an unbound socket sees.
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
// drops, the host's own outgoing ones, as an interface that clients do not connect through shows.
// Bound to that interface, it warns once. Bound to none, or after it kept a SYN, it does not warn.
func TestRunWarnsWhenBoundCaptureKeepsNone(t *testing.T) {
	for _, tc := range []struct {
		name      string
		iface     string
		keepFirst bool // a SYN addressed to this host comes first
		warns     bool
	}{
		{"bound", "eth1", false, true},
		{"unbound", "", false, false},
		{"bound after keeping a SYN", "eth1", true, false},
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
				src.reads <- fakeRead{pkt: testSYN(uint16(1000 + i)), info: packetInfo{pkttype: packetOutgoing}}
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
			counts := fmt.Sprintf("interface=eth1 read=%d outgoing=%[1]d broadcast=0 multicast=0", dropsBeforeWarning)
			if tc.warns && !strings.Contains(out, counts) {
				t.Errorf("warning without %q: %s", counts, out)
			}
		})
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
