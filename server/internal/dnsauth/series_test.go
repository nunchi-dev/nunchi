package dnsauth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/miekg/dns"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// pipeConn is the server side of a pipe that reports remote as its peer: a resolver on any network,
// for serveConn.
type pipeConn struct {
	net.Conn
	remote net.Addr
}

func (c pipeConn) RemoteAddr() net.Addr { return c.remote }
func (c pipeConn) LocalAddr() net.Addr  { return &net.TCPAddr{IP: net.IPv4(10, 77, 0, 10), Port: 53} }

// askFrom sends one TCP query for name to srv as if from the resolver at from.
func askFrom(t *testing.T, srv *Server, from, name string) *dns.Msg {
	t.Helper()
	server, client := net.Pipe()
	defer client.Close()
	go srv.serveConn(pipeConn{Conn: server, remote: net.TCPAddrFromAddrPort(netip.MustParseAddrPort(from))})
	co := &dns.Conn{Conn: client}
	m := new(dns.Msg)
	m.SetQuestion(name, dns.TypeA)
	if err := co.WriteMsg(m); err != nil {
		t.Fatal(err)
	}
	r, err := co.ReadMsg()
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// seriesFixture is a resolver probe name on one or more servers (instances) over one recorder,
// queried one query at a time: each is recorded or dropped before the next is sent, so the store
// takes them in the order they were sent.
type seriesFixture struct {
	rec   *probe.MemoryRecorder
	nonce string
	name  string
	srvs  []*Server
}

func newSeriesFixture(t *testing.T, cfg Config, instances ...string) *seriesFixture {
	t.Helper()
	f := &seriesFixture{rec: probe.NewMemoryRecorder(), nonce: store.NewID("n")}
	f.rec.AddNonce(f.nonce, "sid")
	for _, instance := range instances {
		c := cfg
		c.Instance, c.Zone, c.Key = instance, zone, testKey
		c.A = []netip.Addr{netip.MustParseAddr("10.77.0.10")}
		srv, err := New(c, f.rec)
		if err != nil {
			t.Fatal(err)
		}
		f.srvs = append(f.srvs, srv)
	}
	host, _ := f.srvs[0].ProbeHost(f.nonce)
	f.name = "x." + host + "."
	return f
}

// recordType is the type member of a "dns" observation's data.
func recordType(o store.Observation) string {
	var d struct {
		Type string `json:"type"`
	}
	_ = json.Unmarshal(o.Data, &d)
	return d.Type
}

// split separates the refusal marks, which are outside every budget, from the other observations.
func split(obs []store.Observation) (records []store.Observation, marks int) {
	for _, o := range obs {
		if recordType(o) == "refused" {
			marks++
		} else {
			records = append(records, o)
		}
	}
	return records, marks
}

// settled is how many of the nonce's queries the servers have recorded or dropped.
func (f *seriesFixture) settled() int {
	records, _ := split(f.rec.ByNonce(f.nonce))
	n := len(records)
	for _, srv := range f.srvs {
		_, dropped := srv.Dropped()
		n += int(dropped)
	}
	return n
}

// ask sends the probe name's query to server i from the resolver at from and waits until it is
// recorded or dropped.
func (f *seriesFixture) ask(t *testing.T, i int, from string) {
	t.Helper()
	before := f.settled()
	if r := askFrom(t, f.srvs[i], from, f.name); r.Rcode != dns.RcodeSuccess || len(r.Answer) != 1 {
		t.Fatalf("%s: answer %v", from, r)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := f.rec.WaitFor(ctx, func() bool { return f.settled() > before }); err != nil {
		t.Fatalf("the query from %s was neither recorded nor dropped", from)
	}
}

// queries returns the recorded queries in the order the store took them, and checks that the
// store numbered them 1, 2, ... in that order.
func (f *seriesFixture) queries(t *testing.T) []Query {
	t.Helper()
	var out []Query
	for _, o := range f.rec.ByNonce(f.nonce) {
		if recordType(o) != "query" {
			continue
		}
		q := data[Query](t, o)
		if q.Seq != len(out)+1 {
			t.Errorf("record %d has seq %d", len(out), q.Seq)
		}
		out = append(out, q)
	}
	return out
}

// marks waits until the nonce has n refusal marks and returns them; more than n fail the test.
func (f *seriesFixture) marks(t *testing.T, n int) []Refused {
	t.Helper()
	read := func() []Refused {
		var out []Refused
		for _, o := range f.rec.ByNonce(f.nonce) {
			if recordType(o) == "refused" {
				out = append(out, data[Refused](t, o))
			}
		}
		return out
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = f.rec.WaitFor(ctx, func() bool { return len(read()) >= n })
	got := read()
	if len(got) != n {
		t.Fatalf("%d refusal marks, want %d", len(got), n)
	}
	host, _ := f.srvs[0].ProbeHost(f.nonce)
	for _, m := range got {
		if m.Name != host || m.Instance == "" {
			t.Errorf("mark %+v, want name %s", m, host)
		}
	}
	return got
}

func networksOf(t *testing.T, queries []Query) map[netip.Prefix]bool {
	t.Helper()
	out := map[netip.Prefix]bool{}
	for _, q := range queries {
		out[resolverNetwork(net.TCPAddrFromAddrPort(netip.MustParseAddrPort(q.Resolver)))] = true
	}
	return out
}

// The review's observer repeated the visitor's query from its own network with a forged ECS, and
// the bundle showed a resolver the visitor never used. DNS observations cannot be authenticated,
// so the store numbers them in the order it takes them (the visitor's resolver asks first), and a
// nonce's queries are recorded from at most maxResolverNetworks networks: an observer asking from
// many networks adds at most the rest, and the analysis sees several networks and concludes
// nothing.
func TestQueriesFromManyResolverNetworks(t *testing.T) {
	f := newSeriesFixture(t, Config{}, "ns1")
	// The visitor's resolver asks twice from one /24 and twice from one /48.
	from := []string{"192.0.2.10:5353", "192.0.2.99:5353", "[2001:db8:1:1::53]:5353", "[2001:db8:1:ffff::53]:5353"}
	// Then someone asks from twelve other networks.
	for i := range 12 {
		from = append(from, fmt.Sprintf("198.51.%d.7:5353", i))
	}
	for _, addr := range from {
		f.ask(t, 0, addr)
	}
	// Two networks of the visitor and six of the observer's twelve are recorded, in that order.
	recorded := 4 + maxResolverNetworks - 2
	queries := f.queries(t)
	for i, q := range queries {
		if q.Resolver != from[i] {
			t.Errorf("record %d from %s, want %s", i, q.Resolver, from[i])
		}
	}
	if len(queries) != recorded || len(networksOf(t, queries)) != maxResolverNetworks {
		t.Fatalf("recorded %d queries from %d networks", len(queries), len(networksOf(t, queries)))
	}
	if _, dropped := f.srvs[0].Dropped(); dropped != uint64(len(from)-recorded) {
		t.Fatalf("dropped %d, want %d", dropped, len(from)-recorded)
	}
	// A recorded network may still ask, and its query takes the next place.
	f.ask(t, 0, "192.0.2.10:5353")
	if queries := f.queries(t); len(queries) != recorded+1 || queries[recorded].Resolver != "192.0.2.10:5353" {
		t.Fatalf("a query from a recorded network was not recorded last: %d records", len(queries))
	}
}

// Review round 4, server-probes-2: the order and the network cap lived in a bounded table of the
// probe process. Queries for other probe names, including names of nonces that may no longer
// probe, made the table forget the victim's nonce, and the observer's next queries got seq 1 again
// and eight networks more. The store keeps both now and counts only the queries the gate admits:
// no query for any name changes the victim's numbering or cap.
func TestQueriesForOtherNamesResetNothing(t *testing.T) {
	f := newSeriesFixture(t, Config{MaxNonces: 4}, "ns1")
	f.ask(t, 0, "192.0.2.10:5353") // the visitor's resolver
	junk := make([]string, 16)     // the observer's own nonces, used by their payloads
	for i := range junk {
		nonce := store.NewID("n")
		f.rec.AddNonce(nonce, "observer")
		f.rec.ConsumeNonce(nonce)
		host, _ := f.srvs[0].ProbeHost(nonce)
		junk[i] = "x." + host + "."
	}
	for round := range 4 {
		for i := range 8 {
			f.ask(t, 0, fmt.Sprintf("198.%d.%d.7:5353", 19+round, i))
		}
		for _, name := range junk {
			if r := askFrom(t, f.srvs[0], "203.0.113.7:5353", name); r.Rcode != dns.RcodeNameError {
				t.Fatalf("a used nonce's name: rcode %d", r.Rcode)
			}
		}
	}
	queries := f.queries(t)
	if len(queries) == 0 || queries[0].Resolver != "192.0.2.10:5353" {
		t.Fatalf("the visitor's query is not first: %+v", queries)
	}
	if n := len(networksOf(t, queries)); n != maxResolverNetworks {
		t.Fatalf("recorded queries from %d networks, want %d", n, maxResolverNetworks)
	}
}

// A restarted server, or another instance, continues the nonce's numbering and cap: neither keeps
// a count of its own.
func TestInstancesAndRestartsShareTheSeries(t *testing.T) {
	f := newSeriesFixture(t, Config{}, "ns1", "ns2")
	f.ask(t, 0, "192.0.2.10:5353") // the visitor's resolver, at ns1
	f.ask(t, 1, "198.51.0.7:5353") // someone else, at ns2
	restarted, err := New(Config{Instance: "ns1", Zone: zone, Key: testKey, A: []netip.Addr{netip.MustParseAddr("10.77.0.10")}}, f.rec)
	if err != nil {
		t.Fatal(err)
	}
	f.srvs = append(f.srvs, restarted)
	for i := range 12 {
		f.ask(t, 1+i%2, fmt.Sprintf("198.51.%d.7:5353", 1+i))
	}
	queries := f.queries(t)
	if queries[0].Resolver != "192.0.2.10:5353" || queries[0].Instance != "ns1" || queries[1].Instance != "ns2" {
		t.Fatalf("first records: %+v", queries[:2])
	}
	if n := len(networksOf(t, queries)); n != maxResolverNetworks || len(queries) != maxResolverNetworks {
		t.Fatalf("recorded %d queries from %d networks over two instances and a restart, want %d", len(queries), n, maxResolverNetworks)
	}
}

// Queries and fetches of one nonce share the store's numbering, over UDP and TCP. The fetch
// record keeps its path without the query, which holds the fetch tag.
func TestStoreOrderOfQueriesAndFetches(t *testing.T) {
	f := start(t)
	mux := http.NewServeMux()
	f.srv.RegisterRoutes(mux)
	name := f.label + ".r." + zone + "."
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	wait := func(n int) {
		t.Helper()
		if err := f.rec.WaitFor(ctx, func() bool { return len(f.rec.ByNonce(f.nonce)) == n }); err != nil {
			t.Fatalf("%d records, want %d", len(f.rec.ByNonce(f.nonce)), n)
		}
	}
	f.query(t, "udp", name, dns.TypeA, nil)
	wait(1)
	f.query(t, "tcp", name, dns.TypeAAAA, nil)
	wait(2)
	target := f.srv.FetchTarget(f.nonce)
	req := httptest.NewRequest(http.MethodGet, "http://x"+target, nil)
	req.Host = f.label + ".r." + zone
	mux.ServeHTTP(httptest.NewRecorder(), req)
	wait(3)
	f.query(t, "udp", name, dns.TypeHTTPS, nil)
	wait(4)
	obs := f.rec.ByNonce(f.nonce)
	if q := data[Query](t, obs[0]); q.Seq != 1 || q.Transport != "udp" {
		t.Errorf("first: %+v", q)
	}
	if q := data[Query](t, obs[1]); q.Seq != 2 || q.Transport != "tcp" {
		t.Errorf("second: %+v", q)
	}
	fe := data[Fetch](t, obs[2])
	if fe.Seq != 3 || fe.Type != "fetch" {
		t.Errorf("third: %+v", fe)
	}
	if path, _, _ := strings.Cut(target, "?"); fe.Path != path || strings.Contains(string(obs[2].Data), "t=") {
		t.Errorf("the fetch record keeps %q from %q: the fetch tag must not be stored", fe.Path, target)
	}
	if q := data[Query](t, obs[3]); q.Seq != 4 || q.QType != dns.TypeHTTPS {
		t.Errorf("fourth: %+v", q)
	}
}

// For a URL that names a port, a browser asks about the service there too, under a name of its own.
// That is recorded, but numbered apart: the analysis wants the queries of a probe's name numbered
// without a gap. One that is not recorded hides no resolver.
func TestServiceQueriesAreNumberedApart(t *testing.T) {
	f := newSeriesFixture(t, Config{Budget: probe.Budget{Records: 4, Bytes: 1 << 20}}, "ns1")
	host, _ := f.srvs[0].ProbeHost(f.nonce)
	f.name = host + "."
	f.ask(t, 0, "192.0.2.10:5353")
	for range 2 {
		if r := askFrom(t, f.srvs[0], "192.0.2.10:5353", "_8443._https."+f.name); r.Rcode != dns.RcodeSuccess {
			t.Fatalf("a service query: %v", r)
		}
	}
	f.ask(t, 0, "192.0.2.10:5353")
	var got []string
	for _, o := range f.rec.ByNonce(f.nonce) {
		q := data[Query](t, o)
		got = append(got, fmt.Sprintf("%s %d", q.Type, q.Seq))
	}
	if want := "[query 1 service-query 1 service-query 2 query 2]"; fmt.Sprint(got) != want {
		t.Errorf("recorded %v, want %s", got, want)
	}
	askFrom(t, f.srvs[0], "192.0.2.10:5353", "_8443._https."+f.name) // past the budget
	time.Sleep(50 * time.Millisecond)
	f.marks(t, 0)
}

// Only a service of a probe name is one, and its queries come from as few networks as those for
// the name itself: anyone who saw the name can ask.
func TestServiceQueriesFromManyNetworks(t *testing.T) {
	f := newSeriesFixture(t, Config{}, "ns1")
	host, _ := f.srvs[0].ProbeHost(f.nonce)
	ask := func(name string, i int) {
		t.Helper()
		if r := askFrom(t, f.srvs[0], fmt.Sprintf("192.0.%d.10:5353", i), name+"."); r.Rcode != dns.RcodeSuccess {
			t.Fatalf("%s: %v", name, r)
		}
	}
	for i := range 2 * maxResolverNetworks {
		ask("_8443._https."+host, i)
	}
	ask("_8443._HTTPS."+strings.ToUpper(host), 0)
	ask("_https."+host, 0) // a resolver that minimises names asks for it on its way
	for _, name := range []string{"_x", "_8443._tcp", "_8443._https.x", "_https.x", "x._8443._https", "_08443._https", "_65536._https", "_._https", "8443._https"} {
		ask(name+"."+host, 0)
	}
	got := map[string]int{}
	for _, o := range f.rec.ByNonce(f.nonce) {
		got[data[Query](t, o).Type]++
	}
	if got["service-query"] != maxResolverNetworks+2 || got["query"] != 9 {
		t.Errorf("recorded %v", got)
	}
	f.marks(t, 0)
}

// noSeriesRecorder is a store without ObserveNonceSeries.
type noSeriesRecorder struct{ store.Recorder }

// The module refuses to run rather than number DNS observations itself.
func TestNewNeedsTheStoresSeries(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	_, err := New(Config{Instance: "ns1", Zone: zone, Key: testKey}, noSeriesRecorder{rec})
	if !errors.Is(err, probe.ErrNoSeries) {
		t.Fatalf("err = %v", err)
	}
}
