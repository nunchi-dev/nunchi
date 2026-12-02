package dnsauth

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/miekg/dns"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

const zone = "probe.nunchi.test"

var keyring, _ = probe.NewKeyring(bytes.Repeat([]byte{7}, 32))

type fixture struct {
	srv  *Server
	sink *probe.MemorySink
	udp  string
	tcp  string
}

func start(t *testing.T) *fixture {
	t.Helper()
	sink := probe.NewMemorySink()
	srv, err := NewServer(Config{
		Instance: "ns1",
		Zone:     zone,
		A:        []netip.Addr{netip.MustParseAddr("10.77.0.10")},
		Static: map[string][]netip.Addr{
			"ns1":    {netip.MustParseAddr("10.77.0.10")},
			"stun-b": {netip.MustParseAddr("10.77.0.11"), netip.MustParseAddr("fd00::11")},
		},
		Keyring: keyring,
		Sink:    sink,
	})
	if err != nil {
		t.Fatal(err)
	}
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.ServeUDP(pc) }()
	go func() { _ = srv.ServeTCP(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return &fixture{srv: srv, sink: sink, udp: pc.LocalAddr().String(), tcp: ln.Addr().String()}
}

func (f *fixture) query(t *testing.T, net string, name string, qtype uint16, edit func(*dns.Msg)) *dns.Msg {
	t.Helper()
	m := new(dns.Msg)
	m.SetQuestion(name, qtype)
	if edit != nil {
		edit(m)
	}
	c := &dns.Client{Net: net, Timeout: 2 * time.Second}
	addr := f.udp
	if net == "tcp" {
		addr = f.tcp
	}
	resp, _, err := c.Exchange(m, addr)
	if err != nil {
		t.Fatalf("exchange %s %s: %v", name, dns.TypeToString[qtype], err)
	}
	return resp
}

func withECS(m *dns.Msg) {
	m.SetEdns0(1232, true)
	opt := m.IsEdns0()
	opt.Option = append(opt.Option, &dns.EDNS0_SUBNET{
		Code: dns.EDNS0SUBNET, Family: 1, SourceNetmask: 24, Address: net.ParseIP("198.51.100.0").To4(),
	})
}

func TestProbeQueryIsAnsweredAndRecorded(t *testing.T) {
	f := start(t)
	token := keyring.Token("sid-1")
	// Resolvers may randomise the case of the name (0x20); it is recorded as received.
	name := "Cb1." + strings.ToUpper(token[:4]) + token[4:] + ".R.Probe.Nunchi.Test."

	resp := f.query(t, "udp", name, dns.TypeA, withECS)
	if resp.Rcode != dns.RcodeSuccess || !resp.Authoritative || len(resp.Answer) != 1 {
		t.Fatalf("response: %v", resp)
	}
	if a := resp.Answer[0].(*dns.A); a.A.String() != "10.77.0.10" || a.Hdr.Name != name {
		t.Fatalf("answer: %v", a)
	}
	opt := resp.IsEdns0()
	if opt == nil || len(opt.Option) != 1 || opt.Option[0].(*dns.EDNS0_SUBNET).SourceScope != 0 {
		t.Fatalf("ECS not echoed with scope 0: %v", opt)
	}

	https := f.query(t, "tcp", name, dns.TypeHTTPS, nil)
	if https.Rcode != dns.RcodeSuccess || len(https.Answer) != 0 || len(https.Ns) != 1 {
		t.Fatalf("HTTPS query: %v", https)
	}

	obs := f.sink.ByToken(token)
	if len(obs) != 2 {
		t.Fatalf("%d records, want 2: %+v", len(obs), f.sink.All())
	}
	var q Query
	if err := json.Unmarshal(obs[0].Record, &q); err != nil {
		t.Fatal(err)
	}
	if obs[0].Signal != probe.SignalDNS || obs[0].File != probe.FileDNS {
		t.Fatalf("target %s %s", obs[0].Signal, obs[0].File)
	}
	if q.Kind != "query" || q.QName != name || q.QType != dns.TypeA || q.Transport != "udp" || !q.Flags.RD {
		t.Fatalf("record: %+v", q)
	}
	if q.EDNS == nil || !q.EDNS.DO || q.EDNS.UDPSize != 1232 || len(q.EDNS.Options) != 1 {
		t.Fatalf("EDNS: %+v", q.EDNS)
	}
	if ecs := q.EDNS.Options[0].ECS; ecs == nil || ecs.Address != "198.51.100.0" || ecs.SourcePrefix != 24 {
		t.Fatalf("ECS: %+v", q.EDNS.Options[0])
	}
	// family 1, source /24, scope 0, 198.51.100 (three address octets for a /24).
	if got := q.EDNS.Options[0].Data; got != "00011800c63364" {
		t.Fatalf("ECS option data %s", got)
	}
	raw, err := base64.StdEncoding.DecodeString(q.Raw)
	if err != nil {
		t.Fatal(err)
	}
	var back dns.Msg
	if err := back.Unpack(raw); err != nil || back.Question[0].Name != name {
		t.Fatalf("raw query not preserved: %v", err)
	}
	var q2 Query
	_ = json.Unmarshal(obs[1].Record, &q2)
	if q2.Transport != "tcp" || q2.QType != dns.TypeHTTPS || q2.EDNS != nil {
		t.Fatalf("second record: %+v", q2)
	}
}

func TestNonProbeNames(t *testing.T) {
	f := start(t)
	cases := []struct {
		name  string
		qtype uint16
		rcode int
		n     int
	}{
		{"r." + zone + ".", dns.TypeA, dns.RcodeSuccess, 0}, // empty non-terminal (qname minimisation)
		{"stun-b." + zone + ".", dns.TypeA, dns.RcodeSuccess, 1},
		{"stun-b." + zone + ".", dns.TypeAAAA, dns.RcodeSuccess, 1},
		{zone + ".", dns.TypeNS, dns.RcodeSuccess, 1},
		{zone + ".", dns.TypeSOA, dns.RcodeSuccess, 1},
		{"nope." + zone + ".", dns.TypeA, dns.RcodeNameError, 0},
		{keyring.Token("x")[:23] + "a.r." + zone + ".", dns.TypeA, dns.RcodeNameError, 0}, // bad tag
		{"example.com.", dns.TypeA, dns.RcodeRefused, 0},
	}
	for _, tc := range cases {
		resp := f.query(t, "udp", tc.name, tc.qtype, nil)
		if resp.Rcode != tc.rcode || len(resp.Answer) != tc.n {
			t.Errorf("%s %s: rcode %d answers %d, want %d %d", tc.name, dns.TypeToString[tc.qtype],
				resp.Rcode, len(resp.Answer), tc.rcode, tc.n)
		}
	}
	if got := f.sink.All(); len(got) != 0 {
		t.Fatalf("non-probe names recorded: %+v", got)
	}
}

func TestUnsupportedEDNSVersion(t *testing.T) {
	f := start(t)
	resp := f.query(t, "udp", keyring.Token("s")+".r."+zone+".", dns.TypeA, func(m *dns.Msg) {
		m.SetEdns0(1232, false)
		m.IsEdns0().SetVersion(1)
	})
	if resp.Rcode != dns.RcodeBadVers || len(resp.Answer) != 0 {
		t.Fatalf("response: %v", resp)
	}
}

func TestFetchHandler(t *testing.T) {
	f := start(t)
	token := keyring.Token("sid-1")
	h := f.srv.FetchHandler()

	req := httptest.NewRequest(http.MethodGet, "http://x/p.gif?n=1", nil)
	req.Host = "cb7." + token + ".r." + zone + ":8080"
	req.RemoteAddr = "203.0.113.9:51515"
	req.Header.Set("User-Agent", "probe-test")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/gif" || !bytes.Equal(rec.Body.Bytes(), pixel) {
		t.Fatalf("response %d %v", rec.Code, rec.Header())
	}
	obs := f.sink.ByToken(token)
	if len(obs) != 1 {
		t.Fatalf("records: %+v", f.sink.All())
	}
	var fe Fetch
	_ = json.Unmarshal(obs[0].Record, &fe)
	if fe.Kind != "fetch" || fe.Client != "203.0.113.9:51515" || fe.Path != "/p.gif?n=1" || fe.UserAgent != "probe-test" {
		t.Fatalf("fetch record: %+v", fe)
	}

	for _, host := range []string{"example.com", "r." + zone, "bad.r." + zone} {
		req := httptest.NewRequest(http.MethodGet, "http://x/p.gif", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Errorf("host %s: %d", host, rec.Code)
		}
	}
}

func TestPixelIsAValidGIF(t *testing.T) {
	if len(pixel) != 43 || string(pixel[:6]) != "GIF89a" || pixel[len(pixel)-1] != 0x3b {
		t.Fatal("pixel is not a 1x1 GIF")
	}
}
