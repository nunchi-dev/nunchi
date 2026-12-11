package dnsauth

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/miekg/dns"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

const zone = "probe.nunchi.test"

// testKey signs the channel tags in tests.
var testKey = probe.ChannelKey([]byte("lab-turn-secret-0123456789abcdef"))

// probeLabel returns the tagged probe label of nonce: ProbeHost without the zone part.
func probeLabel(t *testing.T, srv *Server, nonce string) string {
	t.Helper()
	host, ok := srv.ProbeHost(nonce)
	if !ok {
		t.Fatalf("no probe name for %s", nonce)
	}
	return strings.TrimSuffix(host, ".r."+zone)
}

type fixture struct {
	srv   *Server
	rec   *probe.MemoryRecorder
	udp   string
	tcp   string
	nonce string
	label string
	// clockShift is how far the recorder's clock is ahead, in nanoseconds.
	clockShift *atomic.Int64
}

func start(t *testing.T) *fixture {
	t.Helper()
	rec := probe.NewMemoryRecorder()
	// The server's goroutines read the clock, so a test moves it rather than replace it.
	shift := new(atomic.Int64)
	rec.Now = func() time.Time { return time.Now().Add(time.Duration(shift.Load())) }
	nonce := store.NewID("n")
	rec.AddNonce(nonce, "sid-1")
	srv, err := New(Config{
		Instance: "ns1",
		Zone:     zone,
		Key:      testKey,
		A:        []netip.Addr{netip.MustParseAddr("10.77.0.10")},
		Static: map[string][]netip.Addr{
			"ns1":    {netip.MustParseAddr("10.77.0.10")},
			"stun-b": {netip.MustParseAddr("10.77.0.11"), netip.MustParseAddr("fd00::11")},
		},
	}, rec)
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
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx, pc, ln) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	label := probeLabel(t, srv, nonce)
	return &fixture{srv: srv, rec: rec, udp: pc.LocalAddr().String(), tcp: ln.Addr().String(), nonce: nonce, label: label, clockShift: shift}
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

func data[T any](t *testing.T, obs store.Observation) T {
	t.Helper()
	if obs.Kind != store.ObservationDNS || obs.Signal != probe.SignalDNS || obs.At.IsZero() {
		t.Fatalf("observation %+v", obs)
	}
	var v T
	if err := json.Unmarshal(obs.Data, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestNewValidates(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	for name, tc := range map[string]struct {
		cfg Config
		rec store.Recorder
	}{
		"nil recorder": {Config{Zone: zone, Key: testKey}, nil},
		"bad zone":     {Config{Zone: ".", Key: testKey}, rec},
		"bad path":     {Config{Zone: zone, FetchPath: "r.gif", Key: testKey}, rec},
		"no key":       {Config{Zone: zone}, rec},
	} {
		if _, err := New(tc.cfg, tc.rec); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	srv, err := New(Config{Zone: zone, Key: testKey}, rec)
	if err != nil || srv.Name() != "dnsauth" {
		t.Fatal(err)
	}
	if err := srv.Run(context.Background()); err == nil {
		t.Fatal("Run without Listen succeeded")
	}
}

func TestProbeQueryIsAnsweredAndRecorded(t *testing.T) {
	f := start(t)
	host, ok := f.srv.ProbeHost(f.nonce)
	if !ok || host != f.label+".r."+zone {
		t.Fatalf("ProbeHost = %q", host)
	}
	// Resolvers may randomise the case of the name (0x20); it is recorded as received.
	name := "Cb1." + strings.ToUpper(f.label[:4]) + f.label[4:] + ".R.Probe.Nunchi.Test."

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

	// A query is recorded before it is answered.
	obs := f.rec.ByNonce(f.nonce)
	if len(obs) != 2 {
		t.Fatalf("%d records, want 2", len(obs))
	}
	if obs[0].Nonce != f.nonce {
		t.Fatalf("observation nonce %q", obs[0].Nonce)
	}
	q := data[Query](t, obs[0])
	if q.Type != "query" || q.QName != name || q.QType != dns.TypeA || q.Transport != "udp" || !q.Flags.RD {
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
	q2 := data[Query](t, obs[1])
	if q2.Transport != "tcp" || q2.QType != dns.TypeHTTPS || q2.EDNS != nil {
		t.Fatalf("second record: %+v", q2)
	}
}

func TestNonProbeNamesAndUnknownNonces(t *testing.T) {
	f := start(t)
	unknown := probeLabel(t, f.srv, store.NewID("n"))
	bare, _ := probe.Label(f.nonce)
	cssTagged := probe.Token(bare, probe.Tag(testKey, probe.ChannelCSS, f.nonce))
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
		{unknown + ".r." + zone + ".", dns.TypeA, dns.RcodeNameError, 0},   // never issued
		{bare + ".r." + zone + ".", dns.TypeA, dns.RcodeNameError, 0},      // no channel tag
		{cssTagged + ".r." + zone + ".", dns.TypeA, dns.RcodeNameError, 0}, // the CSS tag
		{"bad_label.r." + zone + ".", dns.TypeA, dns.RcodeNameError, 0},
		{"example.com.", dns.TypeA, dns.RcodeRefused, 0},
	}
	for _, tc := range cases {
		resp := f.query(t, "tcp", tc.name, tc.qtype, nil)
		if resp.Rcode != tc.rcode || len(resp.Answer) != tc.n {
			t.Errorf("%s %s: rcode %d answers %d, want %d %d", tc.name, dns.TypeToString[tc.qtype],
				resp.Rcode, len(resp.Answer), tc.rcode, tc.n)
		}
		// Of these the records of the zone itself are asked for over TCP.
		tcp := tc.name == zone+"."
		if resp = f.query(t, "udp", tc.name, tc.qtype, nil); resp.Rcode != tc.rcode || resp.Truncated != tcp || !tcp && len(resp.Answer) != tc.n {
			t.Errorf("%s %s over UDP: %v", tc.name, dns.TypeToString[tc.qtype], resp)
		}
	}
	if got := f.rec.ByNonce(f.nonce); len(got) != 0 {
		t.Fatalf("non-probe names recorded: %+v", got)
	}
}

// A name of the zone can stand for one outside it, whatever is asked of it. That is how a
// certificate authority comes to the challenge for the probe hosts' certificate, which somebody
// else's name server answers.
func TestAliases(t *testing.T) {
	config := func(aliases map[string]string) Config {
		return Config{Zone: zone, Key: testKey, Static: map[string][]netip.Addr{"one": {netip.MustParseAddr("10.77.0.10")}}, CNAME: aliases}
	}
	srv, err := New(config(map[string]string{"_acme-challenge.r": "Challenge.example.org", "a.b.c": "x.example.org."}), probe.NewMemoryRecorder())
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"_acme-challenge.r." + zone + ".", "_ACME-Challenge.R." + strings.ToUpper(zone) + "."} {
		for _, qtype := range []uint16{dns.TypeTXT, dns.TypeCNAME, dns.TypeCAA, dns.TypeA} {
			r := askFrom(t, srv, "192.0.2.1:53", name)
			if qtype != dns.TypeA {
				m := new(dns.Msg)
				m.SetQuestion(name, qtype)
				b, _ := m.Pack()
				q, _ := parseQuery(b)
				out, _ := srv.respond(q, b, udpAddr("192.0.2.1:53"), udpAddr("192.0.2.2:53"), "tcp", time.Now())
				if r = new(dns.Msg); r.Unpack(out) != nil {
					t.Fatal("no answer")
				}
			}
			if r.Rcode != dns.RcodeSuccess || len(r.Answer) != 1 || !r.Authoritative || r.Answer[0].Header().Name != name {
				t.Fatalf("%s: %v", name, r)
			}
			if c, ok := r.Answer[0].(*dns.CNAME); !ok || c.Target != "challenge.example.org." {
				t.Errorf("%s: %v", name, r.Answer)
			}
		}
	}
	for name, rcode := range map[string]int{"c": dns.RcodeSuccess, "b.c": dns.RcodeSuccess, "r": dns.RcodeSuccess, "x.a.b.c": dns.RcodeNameError, "b": dns.RcodeNameError, "_acme-challenge": dns.RcodeNameError} {
		if r := askFrom(t, srv, "192.0.2.1:53", name+"."+zone+"."); r.Rcode != rcode || len(r.Answer) != 0 || len(r.Ns) != 1 {
			t.Errorf("%s: %v", name, r)
		}
	}
	host, _ := srv.ProbeHost(store.NewID("n"))
	for name, target := range map[string]string{
		"@": "x.example.org", "r": "x.example.org", "one": "x.example.org", "": "x.example.org", "x." + zone + ".example.org.": "x.example.org",
		strings.TrimSuffix(host, "."+zone): "x.example.org", "a": "", "b": ".", "c": "x." + zone, "d": zone, "e": "x..example.org",
	} {
		if _, err := New(config(map[string]string{name: target}), probe.NewMemoryRecorder()); err == nil {
			t.Errorf("%q stands for %q", name, target)
		}
	}
}

func udpAddr(s string) net.Addr { return net.UDPAddrFromAddrPort(netip.MustParseAddrPort(s)) }

func TestUnsupportedEDNSVersion(t *testing.T) {
	f := start(t)
	resp := f.query(t, "udp", f.label+".r."+zone+".", dns.TypeA, func(m *dns.Msg) {
		m.SetEdns0(1232, false)
		m.IsEdns0().SetVersion(1)
	})
	if resp.Rcode != dns.RcodeBadVers || len(resp.Answer) != 0 {
		t.Fatalf("response: %v", resp)
	}
}

func TestFetchRoute(t *testing.T) {
	f := start(t)
	mux := http.NewServeMux()
	f.srv.RegisterRoutes(mux)

	target := f.srv.FetchTarget(f.nonce) + "&n=1"
	req := httptest.NewRequest(http.MethodGet, "http://x"+target, nil)
	req.Host = "cb7." + f.label + ".r." + zone + ":8080"
	req.RemoteAddr = "203.0.113.9:51515"
	req.Header.Set("User-Agent", "probe-test")
	req = req.WithContext(store.WithConnID(req.Context(), "c_42"))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/gif" || !bytes.Equal(rec.Body.Bytes(), pixel) {
		t.Fatalf("response %d %v", rec.Code, rec.Header())
	}
	obs := f.rec.ByNonce(f.nonce)
	if len(obs) != 1 || obs[0].ConnID != "c_42" {
		t.Fatalf("observations %+v", obs)
	}
	fe := data[Fetch](t, obs[0])
	if fe.Type != "fetch" || fe.Client != "203.0.113.9:51515" || fe.Path != "/r.gif" || fe.UserAgent != "probe-test" {
		t.Fatalf("fetch record: %+v", fe)
	}

	for _, host := range []string{"example.com", "r." + zone, "bad.r." + zone} {
		req := httptest.NewRequest(http.MethodGet, "http://x"+f.srv.FetchTarget(f.nonce), nil)
		req.Host = host
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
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
