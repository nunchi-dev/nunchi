package dnsauth

import (
	"net"
	"net/netip"
	"slices"
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// maxResolverNetworks is how many resolver networks (the /24 of an IPv4 source, the /48 of an IPv6
// one) a nonce's queries are recorded from at one server. A resolver service asks for a name from a
// few egress networks; queries from further networks are answered but not recorded, and Dropped
// counts them. DNS observations are not authenticated (see Query.Seq), so the cap bounds how many
// networks someone who saw the name can add to the visitor's session.
const maxResolverNetworks = 8

// arrival is what the server noted when a query arrived: the time and, for a probe name, the
// query's place among its nonce's arrivals and whether it may be recorded.
type arrival struct {
	at     time.Time
	seq    int
	record bool
}

// arrivals numbers the queries and fetches of each nonce in the order they reach this server and
// keeps the resolver networks of its queries. It holds a bounded number of nonces, the oldest giving
// way; a nonce that comes back after that is numbered from 1 again.
type arrivals struct {
	mu     sync.Mutex
	nonces *probe.Bounded[string, struct{}, *nonceArrivals]
}

type nonceArrivals struct {
	seq      int            // arrivals so far
	networks []netip.Prefix // networks its queries came from, at most maxResolverNetworks
}

func newArrivals(max int) *arrivals {
	return &arrivals{nonces: probe.NewBounded[string, struct{}, *nonceArrivals](max, 0)}
}

// query notes a query for nonce from resolver. It returns the query's place among the nonce's
// arrivals and whether it may be recorded: not when it comes from a network other than the first
// maxResolverNetworks.
func (a *arrivals) query(nonce string, resolver net.Addr) (seq int, record bool) {
	network := resolverNetwork(resolver)
	a.mu.Lock()
	defer a.mu.Unlock()
	n := a.get(nonce)
	n.seq++
	switch {
	case slices.Contains(n.networks, network):
	case len(n.networks) < maxResolverNetworks:
		n.networks = append(n.networks, network)
	default:
		return n.seq, false
	}
	return n.seq, true
}

// fetch notes a fetch for nonce and returns its place among the nonce's arrivals.
func (a *arrivals) fetch(nonce string) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	n := a.get(nonce)
	n.seq++
	return n.seq
}

func (a *arrivals) get(nonce string) *nonceArrivals {
	n, ok := a.nonces.Get(nonce)
	if !ok {
		n = &nonceArrivals{}
		a.nonces.Add(nonce, struct{}{}, n)
	}
	return n
}

// resolverNetwork returns the network the per-nonce cap counts a resolver address against: its /24
// for IPv4 and its /48 for IPv6, the smallest blocks that are routed on their own. It is the zero
// Prefix for an address without an IP.
func resolverNetwork(addr net.Addr) netip.Prefix {
	ip := probe.SourceIP(addr)
	if !ip.IsValid() {
		return netip.Prefix{}
	}
	bits := 48
	if ip.Is4() {
		bits = 24
	}
	p, _ := ip.Prefix(bits)
	return p
}
