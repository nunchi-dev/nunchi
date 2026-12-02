package syncap_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/netip"
	"slices"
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
