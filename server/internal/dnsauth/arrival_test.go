package dnsauth

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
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

// The review's observer repeated the visitor's query from its own network with a forged ECS, and
// the bundle showed a resolver the visitor never used. DNS observations cannot be authenticated,
// so each now carries its arrival order (the visitor's resolver asks first), and a nonce's queries
// are recorded from at most maxResolverNetworks networks: an observer asking from many networks
// adds at most the rest, and the analysis sees several networks and concludes nothing.
func TestQueriesFromManyResolverNetworks(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	nonce := store.NewID("n")
	rec.AddNonce(nonce, "sid")
	srv, err := New(Config{Instance: "ns1", Zone: zone, Key: testKey, A: []netip.Addr{netip.MustParseAddr("10.77.0.10")}}, rec)
	if err != nil {
		t.Fatal(err)
	}
	host, _ := srv.ProbeHost(nonce)
	name := "x." + host + "."
	// The visitor's resolver asks twice from one /24 and twice from one /48.
	from := []string{"192.0.2.10:5353", "192.0.2.99:5353", "[2001:db8:1:1::53]:5353", "[2001:db8:1:ffff::53]:5353"}
	// Then someone asks from twelve other networks.
	for i := range 12 {
		from = append(from, fmt.Sprintf("198.51.%d.7:5353", i))
	}
	for _, addr := range from {
		if r := askFrom(t, srv, addr, name); r.Rcode != dns.RcodeSuccess || len(r.Answer) != 1 {
			t.Fatalf("%s: answer %v", addr, r)
		}
	}
	// Two networks of the visitor and six of the observer's twelve are recorded.
	recorded := 4 + maxResolverNetworks - 2
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := rec.WaitFor(ctx, func() bool { return len(rec.ByNonce(nonce)) >= recorded }); err != nil {
		t.Fatalf("recorded %d queries, want %d", len(rec.ByNonce(nonce)), recorded)
	}
	obs := rec.ByNonce(nonce)
	queries := make([]Query, len(obs))
	for i, o := range obs {
		queries[i] = data[Query](t, o)
	}
	// Each query is recorded once its answer is out, so the store may get them out of order.
	slices.SortFunc(queries, func(a, b Query) int { return a.Seq - b.Seq })
	networks := map[netip.Prefix]bool{}
	for i, q := range queries {
		if q.Seq != i+1 || q.Resolver != from[i] {
			t.Errorf("record %d: seq %d from %s, want %d from %s", i, q.Seq, q.Resolver, i+1, from[i])
		}
		networks[resolverNetwork(net.TCPAddrFromAddrPort(netip.MustParseAddrPort(q.Resolver)))] = true
	}
	if len(obs) != recorded || len(networks) != maxResolverNetworks {
		t.Fatalf("recorded %d queries from %d networks", len(obs), len(networks))
	}
	if _, dropped := srv.Dropped(); dropped != uint64(len(from)-recorded) {
		t.Fatalf("dropped %d, want %d", dropped, len(from)-recorded)
	}
	// A recorded network may still ask.
	askFrom(t, srv, "192.0.2.10:5353", name)
	if err := rec.WaitFor(ctx, func() bool { return len(rec.ByNonce(nonce)) == recorded+1 }); err != nil {
		t.Fatal("a query from a recorded network was not recorded")
	}
	if q := data[Query](t, rec.ByNonce(nonce)[recorded]); q.Seq != len(from)+1 {
		t.Fatalf("seq %d after %d arrivals", q.Seq, len(from))
	}
}

// Queries and fetches of one nonce share the arrival order, over UDP and TCP.
func TestArrivalOrderOfQueriesAndFetches(t *testing.T) {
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
	req := httptest.NewRequest(http.MethodGet, "http://x"+f.srv.FetchTarget(f.nonce), nil)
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
	if fe := data[Fetch](t, obs[2]); fe.Seq != 3 || fe.Type != "fetch" {
		t.Errorf("third: %+v", fe)
	}
	if q := data[Query](t, obs[3]); q.Seq != 4 || q.QType != dns.TypeHTTPS {
		t.Errorf("fourth: %+v", q)
	}
}
