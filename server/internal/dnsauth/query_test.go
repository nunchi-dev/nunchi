package dnsauth

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/miekg/dns"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

func pack(t testing.TB, name string, qtype uint16, edit ...func(*dns.Msg)) []byte {
	t.Helper()
	m := new(dns.Msg)
	m.SetQuestion(name, qtype)
	for _, e := range edit {
		e(m)
	}
	b, err := m.Pack()
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// hip is a query with a HIP record that names as many servers as fit, each with a pointer to the
// name of the question, which is as long as a name may be.
func hip(size int) []byte {
	b := []byte{0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1}
	for _, n := range []int{63, 63, 63, 61} {
		b = append(append(b, byte(n)), bytes.Repeat([]byte{1}, n)...)
	}
	b = append(b, 0, 0, 1, 0, 1)
	rdata := []byte{0, 0, 0, 0}
	for len(b)+13+len(rdata) < size {
		rdata = append(rdata, 0xc0, 12)
	}
	b = append(b, 0, 0, 55, 0, 1, 0, 0, 0, 0, byte(len(rdata)>>8), byte(len(rdata)))
	return append(b, rdata...)
}

// options is an OPT record with n options of the given bytes, as it is on the wire.
func options(n int, option ...byte) []byte {
	rdata := bytes.Repeat(option, n)
	return append([]byte{0, 0, 41, 4, 0xd0, 0, 0, 0, 0, byte(len(rdata) >> 8), byte(len(rdata))}, rdata...)
}

// with is query b with additional records.
func with(b []byte, records ...[]byte) []byte {
	b = bytes.Clone(b)
	binary.BigEndian.PutUint16(b[10:], binary.BigEndian.Uint16(b[10:])+uint16(len(records)))
	return append(b, bytes.Join(records, nil)...)
}

// Every datagram is read by one goroutine, so what it costs one network to send, it must not cost
// the others to wait for. A query of 4 KB took 3 ms and 2 MB to decode, when each record was, and
// a thousand of them a second kept the server from every other network.
func TestQueriesAreCheapToRead(t *testing.T) {
	plain := pack(t, "a."+zone+".", dns.TypeA)
	for name, b := range map[string][]byte{
		"a record of 1,900 names":  hip(4096),
		"the same in one packet":   hip(1400),
		"a thousand options":       with(plain, options(1000, 0xfd, 0xe9, 0, 0)),
		"five hundred ECS options": with(plain, options(500, 0, 8, 0, 4, 0, 2, 128, 0)),
		"padding":                  with(plain, options(1, append([]byte{0, 12, 0x0e, 0xa6}, make([]byte, 3750)...)...)),
		"empty records":            with(plain, slicesOf(300, []byte{0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0})...),
	} {
		if len(b) > maxQuerySize {
			t.Fatalf("%s: %d bytes", name, len(b))
		}
		if _, ok := parseQuery(b); !ok {
			t.Errorf("%s: no query", name)
		}
		if n := testing.AllocsPerRun(20, func() { parseQuery(b) }); n > 120 {
			t.Errorf("%s: %v allocations", name, n)
		}
	}
}

func slicesOf(n int, b []byte) (out [][]byte) {
	for range n {
		out = append(out, b)
	}
	return out
}

// One network's costly queries do not keep the server from the others.
func TestCostlyQueriesOfOneNetwork(t *testing.T) {
	_, pc := serveScripted(t, Config{}, probe.NewMemoryRecorder())
	bomb := hip(4096)
	start := time.Now()
	for range 3000 {
		pc.in <- scripted{b: bomb, from: "203.0.113.9:5353"}
	}
	m := new(dns.Msg)
	m.SetQuestion("nothing."+zone+".", dns.TypeA)
	pc.ask(t, "198.51.100.7:5353", m)
	lastAnswer(t, pc, "198.51.100.7:5353", 0)
	if took := time.Since(start); took > 3*time.Second { // it was ten
		t.Errorf("the answer to another network took %v", took)
	}
}

// What parseQuery reads is what the library does.
func TestParseQuery(t *testing.T) {
	name := "AbC.n-0123." + zone + "."
	tsig := func(m *dns.Msg) {
		m.Extra = append(m.Extra, &dns.TSIG{Hdr: dns.RR_Header{Name: "key.", Rrtype: dns.TypeTSIG, Class: dns.ClassANY}, Algorithm: dns.HmacSHA256, MAC: "00", MACSize: 1})
	}
	for what, b := range map[string][]byte{
		"plain":           pack(t, name, dns.TypeA),
		"the root":        pack(t, ".", dns.TypeNS),
		"EDNS":            pack(t, name, dns.TypeAAAA, func(m *dns.Msg) { m.SetEdns0(4096, true) }),
		"ECS":             pack(t, name, dns.TypeHTTPS, withECS),
		"padding":         pack(t, name, dns.TypeA, padded(300)),
		"a signature":     pack(t, name, dns.TypeA, withECS, tsig),
		"signed, no EDNS": pack(t, name, dns.TypeA, tsig),
		"flags": pack(t, name, dns.TypeA, func(m *dns.Msg) {
			m.RecursionDesired, m.CheckingDisabled, m.AuthenticatedData, m.Zero = false, true, true, true
		}),
		"another class": pack(t, "version.bind.", dns.TypeTXT, func(m *dns.Msg) { m.Question[0].Qclass = dns.ClassCHAOS }),
		"a notification": pack(t, name, dns.TypeSOA, func(m *dns.Msg) {
			m.Opcode = dns.OpcodeNotify
		}),
	} {
		got, ok := parseQuery(b)
		want := new(dns.Msg)
		if err := want.Unpack(b); err != nil || !ok {
			t.Errorf("%s: %v, %v", what, ok, err)
			continue
		}
		if got.MsgHdr != want.MsgHdr || !reflect.DeepEqual(got.Question, want.Question) {
			t.Errorf("%s: %+v %+v, want %+v %+v", what, got.MsgHdr, got.Question, want.MsgHdr, want.Question)
		}
		if !reflect.DeepEqual(got.IsEdns0(), want.IsEdns0()) {
			t.Errorf("%s: %v, want %v", what, got.IsEdns0(), want.IsEdns0())
		}
		if opt := want.IsEdns0(); opt != nil && got.options != len(opt.Option) {
			t.Errorf("%s: %d options, want %d", what, got.options, len(opt.Option))
		}
	}

	// No resolver sends these.
	plain := pack(t, name, dns.TypeA)
	set := func(at int, v byte) []byte { b := bytes.Clone(plain); b[at] = v; return b }
	opt := options(0)
	for what, b := range map[string][]byte{
		"nothing":                  nil,
		"half a header":            plain[:8],
		"a response":               set(2, 0x80),
		"an answer":                set(7, 1),
		"an authority":             set(9, 1),
		"no question, as it says":  plain[:12],
		"half a question":          plain[:len(plain)-1],
		"a compressed name":        append([]byte{0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0}, 1, 'a', 0xc0, 12, 0, 1, 0, 1),
		"a name in the header":     append([]byte{0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0}, 0xc0, 4, 0, 1, 0, 1),
		"a reserved label":         append([]byte{0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0}, 0x41, 'a', 0, 0, 1, 0, 1),
		"a long name":              append(append([]byte{0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0}, bytes.Repeat([]byte{1, 'a'}, 130)...), 0, 0, 1, 0, 1),
		"a record that is missing": set(11, 1),
		"two OPT records":          with(plain, opt, opt),
		"an OPT record of a name":  with(plain, append([]byte{1, 'a'}, opt...)),
		"options that are cut":     with(plain, append(options(0)[:9:9], 0, 3, 0, 8, 0)),
		"a record that is cut":     with(plain, append(options(0)[:9:9], 0xff, 0xff)),
	} {
		if q, ok := parseQuery(b); ok {
			t.Errorf("%s: %v", what, q)
		}
	}
	// It gets an error for an answer, without its questions.
	if q, ok := parseQuery(set(5, 2)); !ok || len(q.Question) != 0 {
		t.Errorf("two questions: %v %v", q, ok)
	}
}

// The record of a query lists the first 32 of its options, and says how many there were.
func TestManyOptionsAreCounted(t *testing.T) {
	b := with(pack(t, "a."+zone+".", dns.TypeA), options(40, 0xfd, 0xe9, 0, 1, 7))
	q, ok := parseQuery(b)
	if !ok {
		t.Fatal("no query")
	}
	rec := newQuery("ns1", "udp", &net.UDPAddr{}, &net.UDPAddr{}, q, b, 0)
	if rec.EDNS == nil || len(rec.EDNS.Options) != maxOptions || rec.EDNS.OptionCount != 40 || rec.EDNS.Options[31] != (EDNSOption{Code: 0xfde9, Size: 1, Data: "07"}) {
		t.Fatalf("%+v", rec.EDNS)
	}
}

// answerTo is the answer of srv to the datagram b.
func answerTo(t testing.TB, srv *Server, b []byte) (out []byte, forProbe bool) {
	t.Helper()
	q, ok := parseQuery(b)
	if !ok {
		return nil, false
	}
	from := &net.UDPAddr{IP: net.IPv4(203, 0, 113, 9), Port: 5353}
	out, _ = srv.respond(q, b, from, &net.UDPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 53}, "udp", time.Now())
	if nonce, ok := srv.queryNonce(q); ok {
		forProbe, _ = srv.gate.Admitted(t.Context(), nonce)
	}
	return out, forProbe
}

func probeServer(t testing.TB) (srv *Server, host string) {
	t.Helper()
	rec := probe.NewMemoryRecorder()
	nonce := store.NewID("n")
	rec.AddNonce(nonce, "sid")
	srv, err := New(Config{Instance: "ns1", Zone: zone, Key: testKey, Budget: probe.Budget{Records: 1 << 30, Bytes: 1 << 40}, SessionBudget: probe.Budget{Records: 1 << 30, Bytes: 1 << 40},
		A: []netip.Addr{netip.MustParseAddr("10.77.0.10")}, AAAA: []netip.Addr{netip.MustParseAddr("2001:db8::10")},
		Static: map[string][]netip.Addr{"@": {netip.MustParseAddr("10.77.0.10")}, "many": {netip.MustParseAddr("10.77.0.10"), netip.MustParseAddr("10.77.0.11"), netip.MustParseAddr("10.77.0.12")}},
	}, rec)
	if err != nil {
		t.Fatal(err)
	}
	host, _ = srv.ProbeHost(nonce)
	return srv, host + "."
}

// The address that a datagram comes from may be forged, and its owner gets the answer. No answer
// is longer than its query, except the whole one for a probe name, which takes the server's nonce
// and is not much longer.
func TestNoAnswerOverUDPIsLongerThanItsQuery(t *testing.T) {
	srv, host := probeServer(t)
	names := []string{".", "example.com.", zone + ".", "many." + zone + ".", "nothing." + zone + ".", "r." + zone + ".", "x.r." + zone + ".", "x" + host[1:]}
	ecs6 := []byte{0, 8, 0, 4, 0, 2, 128, 0} // an IPv6 /128 that has no address
	var longest float64
	for _, name := range append(names, host, "x."+host, strings.ToUpper(host)) {
		for _, qtype := range []uint16{dns.TypeA, dns.TypeAAAA, dns.TypeHTTPS, dns.TypeNS, dns.TypeSOA, dns.TypeANY, dns.TypeTXT} {
			b := pack(t, name, qtype)
			for what, b := range map[string][]byte{
				"plain": b, "EDNS": with(b, options(0)), "ECS": pack(t, name, qtype, withECS),
				"an odd ECS": with(b, options(1, ecs6...)), "a hundred ECS": with(b, options(100, ecs6...)), "500 ECS": with(b, options(500, ecs6...)),
				"EDNS of another version": with(b, append([]byte{0, 0, 41, 4, 0xd0, 0, 1}, 0, 0, 0, 0)),
				"another class":           pack(t, name, qtype, func(m *dns.Msg) { m.Question[0].Qclass = dns.ClassCHAOS }),
				"a status query":          pack(t, name, qtype, func(m *dns.Msg) { m.Opcode = dns.OpcodeStatus }),
				"two questions":           append(append(bytes.Clone(b[:5]), 2), b[6:]...),
			} {
				out, forProbe := answerTo(t, srv, b)
				ratio := float64(len(out)) / float64(len(b))
				switch {
				case len(out) == 0:
					t.Errorf("%s %s, %s: no answer", name, dns.TypeToString[qtype], what)
				case !forProbe && len(out) > len(b):
					t.Errorf("%s %s, %s: an answer of %d bytes to a query of %d", name, dns.TypeToString[qtype], what, len(out), len(b))
				case forProbe && ratio > longest:
					longest = ratio
					t.Logf("%s, %s: an answer of %d bytes to a query of %d, %.2f times as long", dns.TypeToString[qtype], what, len(out), len(b), ratio)
				}
				if tr := truncatedAnswer(b); len(tr) > len(b) {
					t.Errorf("%s %s, %s: a truncated answer of %d bytes to a query of %d", name, dns.TypeToString[qtype], what, len(tr), len(b))
				}
			}
		}
	}
	if longest == 0 || longest > 2 {
		t.Errorf("an answer for a probe name is up to %.2f times as long as its query", longest)
	}
}

func truncatedAnswer(b []byte) []byte {
	q, ok := parseQuery(b)
	if !ok {
		return nil
	}
	return truncated(q)
}

// At most one ECS option is answered.
func TestOneECSOptionIsAnswered(t *testing.T) {
	srv, host := probeServer(t)
	out, _ := answerTo(t, srv, with(pack(t, host, dns.TypeA), options(3, 0, 8, 0, 7, 0, 1, 24, 0, 198, 51, 100)))
	m := new(dns.Msg)
	if err := m.Unpack(out); err != nil || m.IsEdns0() == nil || len(m.IsEdns0().Option) != 1 {
		t.Fatalf("%v %v", m, err)
	}
}

// Datagrams with a network's forged addresses do not keep it from its answers over TCP, where its
// address is proven.
func TestUDPDoesNotUseUpTCP(t *testing.T) {
	srv, pc := serveScripted(t, Config{MaxPerNetwork: 10}, probe.NewMemoryRecorder())
	for range 10*truncateFactor + 1 {
		pc.in <- scripted{b: []byte{0}, from: "192.0.2.66:53"}
	}
	for i := range 10 * truncateFactor {
		if r := askFrom(t, srv, fmt.Sprintf("192.0.2.%d:5353", 1+i), zone+"."); r.Truncated {
			t.Fatalf("query %d over TCP: %v", i, r)
		}
	}
	// It has a limit of its own.
	server, client := net.Pipe()
	defer client.Close()
	go srv.serveConn(pipeConn{Conn: server, remote: net.TCPAddrFromAddrPort(netip.MustParseAddrPort("192.0.2.9:5353"))})
	co := &dns.Conn{Conn: client}
	m := new(dns.Msg)
	m.SetQuestion(zone+".", dns.TypeA)
	if err := co.WriteMsg(m); err == nil {
		if r, err := co.ReadMsg(); err == nil {
			t.Fatalf("one query too many over TCP: %v", r)
		}
	}
}

// Queries that find no worker leave a line in the log.
func TestDroppedQueriesAreLogged(t *testing.T) {
	var logs bytes.Buffer
	rec := &slowRecorder{MemoryRecorder: probe.NewMemoryRecorder(), delay: 100 * time.Millisecond}
	srv, err := New(Config{Instance: "ns1", Zone: zone, Key: testKey, Workers: 1, Logger: slog.New(slog.NewTextHandler(&logs, nil)), A: []netip.Addr{netip.MustParseAddr("10.77.0.10")}}, rec)
	if err != nil {
		t.Fatal(err)
	}
	pc := newScriptedConn()
	done := make(chan error, 1)
	go func() { done <- srv.Serve(t.Context(), pc, nil) }()
	for i := range 40 {
		m := new(dns.Msg)
		m.SetQuestion(dns.Fqdn(probeLabelOf(t, srv, i)), dns.TypeA)
		pc.ask(t, "203.0.113.9:5353", m)
	}
	pc.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	dropped, _ := srv.Dropped()
	if want := fmt.Sprintf("instance=ns1 count=%d", dropped); dropped == 0 || !strings.Contains(logs.String(), want) {
		t.Fatalf("%d queries were dropped; the log: %s", dropped, &logs)
	}
}

func FuzzParseQuery(f *testing.F) {
	f.Add(pack(f, "a."+zone+".", dns.TypeA, withECS))
	f.Add(pack(f, "a."+zone+".", dns.TypeA, padded(40)))
	f.Add(hip(300))
	f.Add(with(pack(f, ".", dns.TypeNS), options(40, 0, 8, 0, 4, 0, 2, 128, 0)))
	f.Add([]byte{0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 'a', 0xc0, 12, 0, 1, 0, 1})
	f.Add([]byte{0, 1, 0, 0, 0xff, 0xff, 0, 0, 0, 0, 0xff, 0xff})
	f.Fuzz(func(t *testing.T, b []byte) {
		got, ok := parseQuery(b)
		if !ok {
			return
		}
		if len(got.Extra) > 1 || got.IsEdns0() != nil && len(got.IsEdns0().Option) > maxOptions {
			t.Fatalf("%v", got)
		}
		want := new(dns.Msg)
		if want.Unpack(b) != nil || len(got.Question) == 0 {
			return // it reads less
		}
		want.Rcode &= 0xf // the library adds that of the OPT record
		if got.MsgHdr != want.MsgHdr || !reflect.DeepEqual(got.Question, want.Question) {
			t.Fatalf("%+v %+v, want %+v %+v", got.MsgHdr, got.Question, want.MsgHdr, want.Question)
		}
	})
}

// FuzzAnswer answers any datagram, and records it.
func FuzzAnswer(f *testing.F) {
	srv, host := probeServer(f)
	for _, name := range []string{host, "x." + host, zone + ".", "many." + zone + ".", "r." + zone + ".", "example.com."} {
		f.Add(pack(f, name, dns.TypeA, withECS))
		f.Add(with(pack(f, name, dns.TypeHTTPS), options(100, 0, 8, 0, 4, 0, 2, 128, 0)))
	}
	f.Add(hip(300))
	f.Fuzz(func(t *testing.T, b []byte) {
		if len(b) > maxQuerySize {
			return
		}
		out, forProbe := answerTo(t, srv, b)
		if len(out) > len(b) && !forProbe || len(out) > 1232 && len(out) > len(b) {
			t.Fatalf("an answer of %d bytes to a query of %d", len(out), len(b))
		}
		if tr := truncatedAnswer(b); len(tr) > len(b) {
			t.Fatalf("a truncated answer of %d bytes to a query of %d", len(tr), len(b))
		}
	})
}
