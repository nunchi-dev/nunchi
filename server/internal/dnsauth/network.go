package dnsauth

import (
	"net"
	"net/netip"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// seriesDNS is the evidence store's series of a nonce's DNS observations, queries and fetches
// together (store.SeriesRecorder): the store numbers them in the order it takes them (Query.Seq,
// Fetch.Seq) and counts the resolver networks of the queries. No probe process keeps either, so
// neither a restart nor a table making room resets them, and every instance shares them.
const seriesDNS = "dns"

// fetchSeries is the series a fetch joins: the queries', without a distinct value, since the fetch
// comes from the browser. The store wants a MaxDistinct even so.
var fetchSeries = probe.Series{Name: seriesDNS, MaxDistinct: maxResolverNetworks}

// seriesService is the series of the queries about a service of a probe name (isServiceName).
const seriesService = "dns-service"

// maxResolverNetworks is how many resolver networks (the /24 of an IPv4 source, the /48 of an IPv6
// one) a nonce's queries are recorded from, at all instances together. A resolver service asks for
// a name from a few egress networks; queries from further networks are answered but not recorded,
// and Dropped counts them. DNS observations are not authenticated (see Query.Seq), so the cap
// bounds how many networks someone who saw the name can add to the visitor's session.
const maxResolverNetworks = 8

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

// querySeries is the series a query from src joins: its resolver network is the distinct value
// the store counts against maxResolverNetworks (all addresses without an IP count as one).
func querySeries(src net.Addr) probe.Series { return seriesFrom(seriesDNS, src) }

// serviceSeries is querySeries for a query about a service.
func serviceSeries(src net.Addr) probe.Series { return seriesFrom(seriesService, src) }

func seriesFrom(name string, src net.Addr) probe.Series {
	network := "unknown"
	if p := resolverNetwork(src); p.IsValid() {
		network = p.String()
	}
	return probe.Series{Name: name, Distinct: network, MaxDistinct: maxResolverNetworks}
}
