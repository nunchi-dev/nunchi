package stun

import (
	"bytes"
	"cmp"
	"encoding/json"
	"net/netip"
	"slices"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// MappingAlgo is the version of the NAT mapping classification.
const MappingAlgo = "nat-mapping-v1"

// NAT mapping behaviours (RFC 4787, section 4.1).
const (
	// MappingEndpointIndependent: the same mapped address was seen at two probe IP addresses.
	MappingEndpointIndependent = "endpoint-independent"
	// MappingAddressDependent: the mapping changed with the probe IP but not with the port.
	MappingAddressDependent = "address-dependent"
	// MappingAddressAndPortDependent: the mapping changed with the probe port.
	MappingAddressAndPortDependent = "address-and-port-dependent"
	// MappingEndpointDependent: the mapping changed with the probe IP; port dependence was not
	// tested (no alternate port observed).
	MappingEndpointDependent = "endpoint-dependent"
	// MappingUnknown: too few probe addresses were reached.
	MappingUnknown = "unknown"
)

// Mapping is one observation of a client's mapped address at a probe address.
type Mapping struct {
	Transport string
	Server    netip.AddrPort
	Client    netip.AddrPort
}

// MappingVerdict is the mapping behaviour derived from one session's observations for one
// transport and address family. It is a derived value: recompute it from network/stun.jsonl.
type MappingVerdict struct {
	Algo      string `json:"algo"`
	Transport string `json:"transport"`
	Family    string `json:"family"`
	Behavior  string `json:"behavior"`
	// ServerIPs and Servers count the distinct probe IPs and probe addresses reached.
	ServerIPs int `json:"serverIps"`
	Servers   int `json:"servers"`
	// MappedAddresses counts the distinct mapped addresses observed.
	MappedAddresses int `json:"mappedAddresses"`
}

// MappingsFromRecords extracts mappings from network/stun.jsonl lines of one session (whole
// store.Observation lines or bare records): STUN requests and successful TURN authentications that
// came over UDP.
// Unparseable lines are skipped.
func MappingsFromRecords(jsonl []byte) []Mapping {
	var out []Mapping
	for _, line := range bytes.Split(jsonl, []byte("\n")) {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var r struct {
			Type      string `json:"type"`
			Transport string `json:"transport"`
			Server    string `json:"server"`
			Client    string `json:"client"`
			Verdict   *bool  `json:"verdict"`
		}
		if json.Unmarshal(probe.Data(line), &r) != nil {
			continue
		}
		if r.Type != TypeMessage && (r.Type != TypeTURNAuth || r.Verdict == nil || !*r.Verdict) {
			continue
		}
		// A TCP or TLS connection has a mapping of its own, so it tells nothing of how the NAT maps
		// one socket's packets to several destinations: only UDP requests count.
		if r.Transport != TransportUDP {
			continue
		}
		server, err1 := netip.ParseAddrPort(r.Server)
		client, err2 := netip.ParseAddrPort(r.Client)
		if err1 != nil || err2 != nil {
			continue
		}
		out = append(out, Mapping{Transport: r.Transport, Server: server, Client: client})
	}
	return out
}

// ClassifyMapping derives the NAT mapping behaviour per transport and client address family.
//
// It assumes what browsers do: the requests to all probe addresses leave from one socket per
// interface. Under that assumption a mapped address seen at two probe IPs proves
// endpoint-independent mapping; otherwise, if the client reached two ports of one probe IP, the
// same mapped address at both shows address-dependent mapping and different ones show
// address-and-port-dependent mapping.
func ClassifyMapping(mappings []Mapping) []MappingVerdict {
	type groupKey struct{ transport, family string }
	groups := map[groupKey][]Mapping{}
	var order []groupKey
	for _, m := range mappings {
		fam := "ipv4"
		if m.Client.Addr().Unmap().Is6() {
			fam = "ipv6"
		}
		k := groupKey{m.Transport, fam}
		if _, ok := groups[k]; !ok {
			order = append(order, k)
		}
		groups[k] = append(groups[k], m)
	}
	slices.SortFunc(order, func(a, b groupKey) int {
		if c := cmp.Compare(a.transport, b.transport); c != 0 {
			return c
		}
		return cmp.Compare(a.family, b.family)
	})
	out := make([]MappingVerdict, 0, len(order))
	for _, k := range order {
		v := classifyGroup(groups[k])
		v.Transport, v.Family = k.transport, k.family
		out = append(out, v)
	}
	return out
}

func classifyGroup(ms []Mapping) MappingVerdict {
	byServer := map[netip.AddrPort]map[netip.AddrPort]bool{}
	byIP := map[netip.Addr]map[netip.AddrPort]bool{}
	mapped := map[netip.AddrPort]bool{}
	for _, m := range ms {
		srv := netip.AddrPortFrom(m.Server.Addr().Unmap(), m.Server.Port())
		cli := netip.AddrPortFrom(m.Client.Addr().Unmap(), m.Client.Port())
		if byServer[srv] == nil {
			byServer[srv] = map[netip.AddrPort]bool{}
		}
		byServer[srv][cli] = true
		if byIP[srv.Addr()] == nil {
			byIP[srv.Addr()] = map[netip.AddrPort]bool{}
		}
		byIP[srv.Addr()][cli] = true
		mapped[cli] = true
	}
	v := MappingVerdict{
		Algo:            MappingAlgo,
		Behavior:        MappingUnknown,
		ServerIPs:       len(byIP),
		Servers:         len(byServer),
		MappedAddresses: len(mapped),
	}

	// A mapped address seen at two probe IPs.
	seenAt := map[netip.AddrPort]int{}
	for _, clients := range byIP {
		for c := range clients {
			seenAt[c]++
		}
	}
	for _, n := range seenAt {
		if n >= 2 {
			v.Behavior = MappingEndpointIndependent
			return v
		}
	}

	// Pairs of ports on one probe IP.
	portPairs, sharedPair := 0, false
	servers := make([]netip.AddrPort, 0, len(byServer))
	for s := range byServer {
		servers = append(servers, s)
	}
	for i := range servers {
		for j := i + 1; j < len(servers); j++ {
			if servers[i].Addr() != servers[j].Addr() {
				continue
			}
			portPairs++
			for c := range byServer[servers[i]] {
				if byServer[servers[j]][c] {
					sharedPair = true
				}
			}
		}
	}
	switch {
	case portPairs > 0 && !sharedPair:
		v.Behavior = MappingAddressAndPortDependent
	case len(byIP) >= 2 && portPairs > 0:
		v.Behavior = MappingAddressDependent
	case len(byIP) >= 2:
		v.Behavior = MappingEndpointDependent
	}
	return v
}
