package syncap_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"net/netip"
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/bpf"

	"github.com/nunchi-dev/nunchi/server/internal/syncap"
	"github.com/nunchi-dev/nunchi/server/internal/syncap/syntest"
)

var (
	client4 = netip.MustParseAddrPort("192.0.2.10:51000")
	server4 = netip.MustParseAddrPort("198.51.100.1:443")
	client6 = netip.MustParseAddrPort("[2001:db8::10]:51000")
	server6 = netip.MustParseAddrPort("[2001:db8::1]:443")
)

func TestParseSYN(t *testing.T) {
	pkt := syntest.LinuxSYN(client4, server4).Bytes()
	s, err := syncap.ParseSYN(pkt)
	if err != nil {
		t.Fatal(err)
	}
	if !s.IsSYN() || s.IPVersion != 4 || s.TTL != 64 || !s.DF || s.IPID != 0x5a3c || s.Window != 64240 {
		t.Errorf("syn = %+v", s)
	}
	if s.Remote() != client4 || s.DstPort != 443 || s.Dst != server4.Addr() {
		t.Errorf("addresses %v -> %v:%d", s.Remote(), s.Dst, s.DstPort)
	}
	kinds := make([]uint8, len(s.Options))
	for i, o := range s.Options {
		kinds[i] = o.Kind
	}
	if !slices.Equal(kinds, []uint8{2, 4, 8, 1, 3}) {
		t.Errorf("option kinds = %v", kinds)
	}
	raw := s.Raw()
	if raw.MSS == nil || *raw.MSS != 1460 || raw.WindowScale == nil || *raw.WindowScale != 7 || raw.TimestampVal == nil || *raw.TimestampVal != 0x12d687 {
		t.Errorf("raw = %+v", raw)
	}
	if !bytes.Equal(s.TCPHeader()[:2], []byte{0xc7, 0x38}) || len(s.TCPHeader()) != 40 {
		t.Errorf("tcp header = %x", s.TCPHeader())
	}
	if _, err := json.Marshal(raw); err != nil {
		t.Fatal(err)
	}

	v6 := syntest.LinuxSYN(client6, server6)
	v6.FlowLabel = 0xabcde
	s6, err := syncap.ParseSYN(v6.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if s6.IPVersion != 6 || s6.FlowLabel != 0xabcde || s6.Remote() != client6 || s6.TTL != 64 {
		t.Errorf("v6 syn = %+v", s6)
	}

	frag := syntest.LinuxSYN(client4, server4).Bytes()
	frag[6] |= 0x20 // MF
	for name, bad := range map[string][]byte{"fragment": frag, "udp": append(append([]byte(nil), pkt[:9]...), append([]byte{17}, pkt[10:]...)...), "short": pkt[:30], "empty": nil} {
		if _, err := syncap.ParseSYN(bad); err == nil {
			t.Errorf("%s: parsed", name)
		}
	}
}

func TestPCAPNGRoundTrip(t *testing.T) {
	at := time.Date(2026, 12, 2, 9, 0, 0, 123456000, time.UTC)
	in := []syncap.Packet{
		{LinkType: syncap.LinkTypeRaw, Data: syntest.LinuxSYN(client4, server4).Bytes(), At: at},
		{LinkType: syncap.LinkTypeRaw, Data: syntest.WindowsSYN(client6, server6).Bytes(), At: at.Add(time.Second)},
	}
	var a, b bytes.Buffer
	if err := syncap.WritePCAPNG(&a, in); err != nil {
		t.Fatal(err)
	}
	if err := syncap.WritePCAPNG(&b, in); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(a.Bytes(), b.Bytes()) {
		t.Errorf("pcapng output is not deterministic")
	}
	out, err := syncap.ReadPCAPNG(a.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != 2 {
		t.Fatalf("read %d packets", len(out))
	}
	for i := range in {
		if !bytes.Equal(out[i].Data, in[i].Data) || !out[i].At.Equal(in[i].At) || out[i].LinkType != syncap.LinkTypeRaw {
			t.Errorf("packet %d = %+v", i, out[i])
		}
	}
	if _, err := syncap.ReadPCAPNG(a.Bytes()[:len(a.Bytes())-3]); err == nil {
		t.Errorf("truncated pcapng accepted")
	}
}

func TestIPPacket(t *testing.T) {
	ip := syntest.LinuxSYN(client4, server4).Bytes()
	eth := append(append(make([]byte, 12), 0x81, 0x00, 0x00, 0x05, 0x08, 0x00), ip...) // VLAN-tagged
	sll2 := append(append([]byte{0x08, 0x00}, make([]byte, 18)...), ip...)
	cases := map[uint16][]byte{syncap.LinkTypeEthernet: eth, syncap.LinkTypeSLL2: sll2, syncap.LinkTypeRaw: ip,
		syncap.LinkTypeNull: append([]byte{2, 0, 0, 0}, ip...)}
	for lt, frame := range cases {
		got, err := syncap.IPPacket(lt, frame)
		if err != nil || !bytes.Equal(got, ip) {
			t.Errorf("link type %d: %v", lt, err)
		}
	}
}

func runFilter(t *testing.T, ports []uint16, pkt []byte) int {
	t.Helper()
	raw, err := syncap.SYNFilterForTest(ports, 2048)
	if err != nil {
		t.Fatal(err)
	}
	prog, ok := bpf.Disassemble(raw)
	if !ok {
		t.Fatalf("filter does not disassemble: %v", prog)
	}
	vm, err := bpf.NewVM(prog)
	if err != nil {
		t.Fatal(err)
	}
	n, err := vm.Run(pkt)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// The socket filter runs in the kernel; x/net/bpf's VM runs the same program here.
func TestSYNFilter(t *testing.T) {
	syn4 := syntest.LinuxSYN(client4, server4).Bytes()
	syn6 := syntest.LinuxSYN(client6, server6).Bytes()
	synAck := syntest.LinuxSYN(client4, server4)
	synAck.Flags = 0x12
	other := syntest.LinuxSYN(client4, netip.MustParseAddrPort("198.51.100.1:22"))
	frag := syntest.LinuxSYN(client4, server4).Bytes()
	frag[7] = 1 // fragment offset
	withIPOpts := syntest.LinuxSYN(client4, server4)
	withIPOpts.IPOptions = []byte{1, 1, 1, 0}

	cases := []struct {
		name  string
		ports []uint16
		pkt   []byte
		want  bool
	}{
		{"v4 syn", []uint16{443, 80}, syn4, true},
		{"v6 syn", []uint16{80, 443}, syn6, true},
		{"syn-ack", []uint16{443}, synAck.Bytes(), false},
		{"other port", []uint16{443}, other.Bytes(), false},
		{"any port", nil, other.Bytes(), true},
		{"any port v6", nil, syn6, true},
		{"fragment", nil, frag, false},
		{"ip options", []uint16{443}, withIPOpts.Bytes(), true},
		{"arp", nil, []byte{0x00, 0x01, 0x08, 0x00, 0x06, 0x04, 0x00, 0x01}, false},
	}
	for _, tc := range cases {
		if got := runFilter(t, tc.ports, tc.pkt) > 0; got != tc.want {
			t.Errorf("%s: accepted = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestTableTakeWaitsAndExpires(t *testing.T) {
	now := time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	table := syncap.NewTable(30*time.Second, 0, clock)
	pkt := syntest.LinuxSYN(client4, server4).Bytes()
	s, _ := syncap.ParseSYN(pkt)

	// Accept races ahead of the packet reader: Take waits for Add.
	got := make(chan []syncap.Packet, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		mapped := netip.AddrPortFrom(netip.AddrFrom16(client4.Addr().As16()), client4.Port()) // ::ffff:192.0.2.10
		got <- table.Take(ctx, mapped, 443)
	}()
	time.Sleep(20 * time.Millisecond)
	table.Add(syncap.Packet{LinkType: syncap.LinkTypeRaw, Data: pkt, At: now}, s)
	table.Add(syncap.Packet{LinkType: syncap.LinkTypeRaw, Data: pkt, At: now.Add(time.Second)}, s) // retransmission
	pkts := <-got
	if len(pkts) < 1 || !bytes.Equal(pkts[0].Data, pkt) {
		t.Fatalf("take = %+v", pkts)
	}

	// A connection without a captured SYN returns nothing when the context ends.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	if pkts := table.Take(ctx, netip.MustParseAddrPort("192.0.2.99:1"), 443); pkts != nil {
		t.Errorf("unexpected packets %+v", pkts)
	}
	table.Add(syncap.Packet{Data: pkt, At: now}, s)
	now = now.Add(time.Minute)
	table.Sweep()
	if table.Len() != 0 {
		t.Errorf("expired SYN kept: %d entries", table.Len())
	}
}

// clock is a test clock that the goroutines of waiting Takes can read safely.
type clock struct {
	mu  sync.Mutex
	now time.Time
}

func newClock() *clock { return &clock{now: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)} }

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func addSYN(t *testing.T, table *syncap.Table, pkt []byte, at time.Time) {
	t.Helper()
	s, err := syncap.ParseSYN(pkt)
	if err != nil {
		t.Fatal(err)
	}
	table.Add(syncap.Packet{LinkType: syncap.LinkTypeRaw, Data: s.Packet, At: at}, s)
}

// takeNow returns the SYNs of a connection that the table holds, without waiting.
func takeNow(table *syncap.Table, remote netip.AddrPort, local uint16) []syncap.Packet {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	return table.Take(ctx, remote, local)
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !cond(); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

// linuxRetransmission is LinuxSYN sent again later: Linux increments the IP ID and the timestamp.
func linuxRetransmission(src, dst netip.AddrPort, try int) syntest.SYN {
	s := syntest.LinuxSYN(src, dst)
	s.IPID += uint16(try)
	s.Options = syntest.Opts(syntest.MSS(1460), syntest.SACKOK(), syntest.TS(0x0012d687+uint32(try)*1000, 0), syntest.NOP(), syntest.WS(7))
	return s
}

// TestTableByteBudget floods the table as anyone on the Internet can: thousands of client ports,
// each sending 16 SYNs that carry 1440 bytes of payload and differ in their IP ID and timestamp.
func TestTableByteBudget(t *testing.T) {
	const budget = 1 << 20
	const ports = 4096
	clock := newClock()
	table := syncap.NewTableForTest(0, 0, budget, clock.Now)
	payload := bytes.Repeat([]byte{0xa5}, 1440)
	syn := func(port uint16, try int) []byte {
		s := linuxRetransmission(netip.AddrPortFrom(client4.Addr(), port), server4, try)
		s.Payload = payload
		return s.Bytes()
	}

	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	for port := uint16(1); port <= ports; port++ {
		for try := range 16 {
			addSYN(t, table, syn(port, try), clock.Now().Add(time.Duration(try)*time.Second))
			if n := table.Bytes(); n > budget {
				t.Fatalf("table holds %d packet bytes, budget %d", n, budget)
			}
		}
	}
	runtime.GC()
	runtime.ReadMemStats(&after)
	// Kept whole, the flood would take about 94 MiB; the budget and the bookkeeping of the entries
	// it holds take under 2 MiB.
	grown := int64(after.HeapAlloc) - int64(before.HeapAlloc)
	t.Logf("heap grew by %d bytes", grown)
	if grown > 4*budget {
		t.Errorf("heap grew by %d bytes", grown)
	}

	// The newest connection is kept: its first SYN whole, its retransmissions as IP and TCP headers.
	pkts := takeNow(table, netip.AddrPortFrom(client4.Addr(), ports), 443)
	if len(pkts) != 16 {
		t.Fatalf("newest connection: %d SYNs", len(pkts))
	}
	for try, p := range pkts {
		want := syn(ports, try)
		if try > 0 {
			want = want[:60]
		}
		if !bytes.Equal(p.Data, want) {
			t.Errorf("SYN %d of the newest connection: %d bytes, want %d", try, len(p.Data), len(want))
		}
	}
	// The oldest connections were evicted.
	if pkts := takeNow(table, netip.AddrPortFrom(client4.Addr(), 1), 443); pkts != nil {
		t.Errorf("oldest connection kept with %d SYNs", len(pkts))
	}
}

// TestTableDropsCopies covers what a packet socket bound to no interface reads on a host with a
// bond, a VLAN or a bridge: every frame once for each device it passes.
func TestTableDropsCopies(t *testing.T) {
	at := time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC)
	table := syncap.NewTable(0, 0, nil)

	first := syntest.LinuxSYN(client4, server4).Bytes()
	soon := linuxRetransmission(client4, server4, 1).Bytes()
	later := linuxRetransmission(client4, server4, 2).Bytes()
	addSYN(t, table, first, at)
	addSYN(t, table, first, at.Add(20*time.Microsecond)) // the copy on the second device
	addSYN(t, table, soon, at.Add(time.Millisecond))     // differs: a retransmission, however soon
	addSYN(t, table, later, at.Add(time.Second))
	addSYN(t, table, later, at.Add(time.Second))

	// Windows sends IPv6 SYNs without timestamps: a retransmission repeats the first SYN byte for
	// byte, a second later, and is kept.
	win := syntest.WindowsSYN(client6, server6).Bytes()
	addSYN(t, table, win, at)
	addSYN(t, table, win, at.Add(time.Microsecond))
	addSYN(t, table, win, at.Add(time.Second))
	addSYN(t, table, win, at.Add(time.Second+time.Microsecond))

	// A copy of a retransmission that is kept as headers only is recognised as well.
	tfoClient := netip.AddrPortFrom(client4.Addr(), 51001)
	tfo := syntest.LinuxSYN(tfoClient, server4)
	tfo.Payload = []byte("GET / HTTP/1.1\r\n\r\n") // TCP Fast Open data
	tfoRetrans := linuxRetransmission(tfoClient, server4, 1)
	tfoRetrans.Payload = tfo.Payload
	addSYN(t, table, tfo.Bytes(), at)
	addSYN(t, table, tfoRetrans.Bytes(), at.Add(time.Second))
	addSYN(t, table, tfoRetrans.Bytes(), at.Add(time.Second+time.Microsecond))

	for _, tc := range []struct {
		name   string
		remote netip.AddrPort
		want   [][]byte
	}{
		{"linux", client4, [][]byte{first, soon, later}},
		{"windows ipv6", client6, [][]byte{win, win}},
		{"fast open", tfoClient, [][]byte{tfo.Bytes(), tfoRetrans.Bytes()[:60]}},
	} {
		pkts := takeNow(table, tc.remote, 443)
		if len(pkts) != len(tc.want) {
			t.Errorf("%s: %d SYNs, want %d", tc.name, len(pkts), len(tc.want))
			continue
		}
		for i, p := range pkts {
			if !bytes.Equal(p.Data, tc.want[i]) {
				t.Errorf("%s: SYN %d = %x", tc.name, i, p.Data)
			}
		}
	}
}

// TestTableEvictsOldestFirst fills a table of 10 entries while a connection waits for its SYN.
func TestTableEvictsOldestFirst(t *testing.T) {
	clock := newClock()
	table := syncap.NewTable(30*time.Second, 10, clock.Now)
	client := func(port uint16) netip.AddrPort { return netip.AddrPortFrom(client4.Addr(), port) }
	syn := func(port uint16) []byte { return syntest.LinuxSYN(client(port), server4).Bytes() }
	takeLater := func(port uint16) <-chan []syncap.Packet {
		got := make(chan []syncap.Packet, 1)
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
			defer cancel()
			got <- table.Take(ctx, client(port), 443)
		}()
		return got
	}
	expectSYN := func(got <-chan []syncap.Packet) {
		t.Helper()
		select {
		case pkts := <-got:
			if len(pkts) != 1 {
				t.Errorf("waiting take = %+v", pkts)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("the waiting take lost its entry")
		}
	}

	// The connection is accepted before its SYN is read; then a flood fills the table.
	got := takeLater(999)
	waitFor(t, "the waiting take", func() bool { return table.Len() == 1 })
	for port := uint16(1000); port < 1020; port++ {
		addSYN(t, table, syn(port), clock.Now())
		clock.Advance(10 * time.Millisecond)
	}
	if n := table.Len(); n != 10 {
		t.Errorf("table holds %d entries, want 10", n)
	}
	for port := uint16(1000); port < 1020; port++ {
		want := 0
		if port >= 1011 { // the newest nine, next to the entry the take waits on
			want = 1
		}
		if pkts := takeNow(table, client(port), 443); len(pkts) != want {
			t.Errorf("port %d: %d SYNs, want %d", port, len(pkts), want)
		}
	}
	addSYN(t, table, syn(999), clock.Now())
	expectSYN(got)

	// Expiry spares an entry that a take waits on, too.
	got = takeLater(998)
	waitFor(t, "the second waiting take", func() bool { return table.Len() == 1 })
	clock.Advance(time.Minute)
	table.Sweep()
	addSYN(t, table, syn(998), clock.Now())
	expectSYN(got)
	if n := table.Len(); n != 0 {
		t.Errorf("table holds %d entries after the takes", n)
	}
}

// TestTableIgnoresZones covers a client on a link-local IPv6 address: the address of the accepted
// connection carries the zone, the source address of the packet does not.
func TestTableIgnoresZones(t *testing.T) {
	at := time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC)
	table := syncap.NewTable(0, 0, nil)
	addSYN(t, table, syntest.LinuxSYN(netip.MustParseAddrPort("[fe80::1234]:51000"), netip.MustParseAddrPort("[fe80::1]:443")).Bytes(), at)
	if pkts := takeNow(table, netip.MustParseAddrPort("[fe80::1234%eth0]:51000"), 443); len(pkts) != 1 {
		t.Errorf("link-local client: %d SYNs", len(pkts))
	}
	// The packet's address is normalised the same way: an IPv6 packet from an IPv4-mapped address.
	addSYN(t, table, syntest.LinuxSYN(netip.MustParseAddrPort("[::ffff:192.0.2.20]:51000"), server6).Bytes(), at)
	if pkts := takeNow(table, netip.MustParseAddrPort("192.0.2.20:51000"), 443); len(pkts) != 1 {
		t.Errorf("IPv4-mapped client: %d SYNs", len(pkts))
	}
	if n := table.Len(); n != 0 {
		t.Errorf("table holds %d entries", n)
	}
}

func TestPCAPNGTruncatedPacket(t *testing.T) {
	s := syntest.LinuxSYN(client4, server4)
	s.Payload = make([]byte, 100)
	whole := s.Bytes()
	in := []syncap.Packet{
		{LinkType: syncap.LinkTypeRaw, Data: whole},
		{LinkType: syncap.LinkTypeRaw, Data: whole[:60]}, // a retransmission kept as headers
	}
	var buf bytes.Buffer
	if err := syncap.WritePCAPNG(&buf, in); err != nil {
		t.Fatal(err)
	}
	// The enhanced packet blocks follow the section header (28 bytes) and interface (20 bytes)
	// blocks; their captured and original lengths are at offsets 20 and 24.
	b := buf.Bytes()[28+20:]
	for i, p := range in {
		capLen, origLen := binary.LittleEndian.Uint32(b[20:24]), binary.LittleEndian.Uint32(b[24:28])
		if capLen != uint32(len(p.Data)) || origLen != uint32(len(whole)) {
			t.Errorf("packet %d: captured %d of %d bytes, want %d of %d", i, capLen, origLen, len(p.Data), len(whole))
		}
		b = b[binary.LittleEndian.Uint32(b[4:8]):]
	}
	out, err := syncap.ReadPCAPNG(buf.Bytes())
	if err != nil || len(out) != 2 || !bytes.Equal(out[1].Data, whole[:60]) {
		t.Errorf("read back %+v, %v", out, err)
	}
}

func FuzzParseSYN(f *testing.F) {
	f.Add(syntest.LinuxSYN(client4, server4).Bytes())
	f.Add(syntest.WindowsSYN(client6, server6).Bytes())
	f.Fuzz(func(t *testing.T, pkt []byte) {
		s, err := syncap.ParseSYN(pkt)
		if err != nil {
			return
		}
		if len(s.TCPHeader()) != s.DataOffset {
			t.Fatalf("tcp header length %d, data offset %d", len(s.TCPHeader()), s.DataOffset)
		}
		_ = s.Raw()
	})
}

func FuzzReadPCAPNG(f *testing.F) {
	var buf bytes.Buffer
	_ = syncap.WritePCAPNG(&buf, []syncap.Packet{{LinkType: syncap.LinkTypeRaw, Data: syntest.LinuxSYN(client4, server4).Bytes()}})
	f.Add(buf.Bytes())
	f.Fuzz(func(t *testing.T, data []byte) {
		_, _ = syncap.ReadPCAPNG(data)
	})
}
