package ingest

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"maps"
	"net/netip"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/ingest/ipintel"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// ServerRecord is one line of network/signals.jsonl: the SignalResult of a signal captured on the
// server (docs/specs/evidence-bundle.md, "Records"), with ctx "server" and the parsed fields in
// raw. The byte captures stay in the other network/ files.
type ServerRecord struct {
	ID  string                `json:"id"`
	V   int                   `json:"v"`
	Ctx string                `json:"ctx"`
	OK  bool                  `json:"ok"`
	Err *contract.SignalError `json:"err"`
	Ms  float64               `json:"ms"`
	Raw map[string]any        `json:"raw"`
}

// connEvidence is one connection and what was decoded from its captures.
type connEvidence struct {
	rec     store.ConnRecord
	derived ConnDerived
}

// asJSON turns a typed value into the generic form canonjson writes, keeping numbers exact.
func asJSON(v any) any {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var out any
	if dec.Decode(&out) != nil {
		return nil
	}
	return out
}

func asObject(v any) map[string]any {
	m, _ := asJSON(v).(map[string]any)
	if m == nil {
		m = map[string]any{}
	}
	return m
}

func observationData(o store.Observation) map[string]any { return asObject(o.Data) }

// validText returns s with every byte that is not part of valid UTF-8 replaced by U+FFFD, as
// encoding/json writes struct fields. Request lines and header fields come from the wire and may
// hold any bytes; the bytes themselves are kept in the capture files.
func validText(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	var b strings.Builder
	for _, r := range s { // an invalid byte yields U+FFFD and advances one byte
		b.WriteRune(r)
	}
	return b.String()
}

// firstPartyRecord builds the raw of storage.persistence-audit from the visitor ids recorded for
// a session, oldest first (network/first-party.jsonl): firstPartyId is the id recorded last, the
// one the browser held when the session ended, and otherFirstPartyIds lists the other ids the
// session saw, each once, in the order they first appeared. It is left out when there is none.
func firstPartyRecord(ids []any) map[string]any {
	var seen []string
	for _, v := range ids {
		entry, _ := v.(map[string]any)
		if id, ok := entry["firstPartyId"].(string); ok && id != "" {
			seen = append(seen, id)
		}
	}
	if len(seen) == 0 {
		return nil
	}
	last := seen[len(seen)-1]
	raw := map[string]any{"firstPartyId": last}
	var others []any
	for i, id := range seen {
		if id != last && !slices.Contains(seen[:i], id) {
			others = append(others, id)
		}
	}
	if len(others) > 0 {
		raw["otherFirstPartyIds"] = others
	}
	return raw
}

// MaxConnEntryBytes bounds the fields of one connection in a per-connection record of
// network/signals.jsonl, in canonical JSON. A real ClientHello or header block takes a few KiB;
// a larger entry, which only a crafted capture yields, is replaced by its digest form
// {connId, $digest, bytes}: the SHA-256 and size of the entry's canonical form, whose bytes the
// capture files keep. A session binds at most MaxSessionConns connections, and a record lists
// each once and its primary once more, so the file stays far below the 64 MiB of a bundle file
// (docs/specs/evidence-bundle.md, "Limits on bundle files").
const MaxConnEntryBytes = 16 << 10

// boundEntry returns a connection's entry, or its digest form when it is over MaxConnEntryBytes.
func boundEntry(entry map[string]any) map[string]any {
	canon, err := canonjson.Marshal(entry)
	if err != nil || len(canon) <= MaxConnEntryBytes {
		return entry // an entry that does not encode fails the seal, which reports it
	}
	sum := sha256.Sum256(canon)
	return map[string]any{"connId": entry["connId"], "$digest": hex.EncodeToString(sum[:]), "bytes": len(canon)}
}

// ipSnapshotter is an IPLookup that pins its sources for several lookups (ipintel.Resolver).
type ipSnapshotter interface {
	Snapshot() *ipintel.Snapshot
}

// queryNetwork is the resolver network of a DNS query's source address: its IPv4 /24 or IPv6 /48,
// the unit in which dnsauth bounds the networks it records.
func queryNetwork(addr netip.Addr) netip.Prefix {
	addr = addr.Unmap().WithZone("")
	bits := 48
	if addr.Is4() {
		bits = 24
	}
	p, _ := addr.Prefix(bits)
	return p
}

// resolverNetworks builds resolverNetworks and sources of the net.dns.resolver raw (registry N8):
// one entry per resolver network of the recorded queries, in order of first appearance (fetches
// do not count: their client is the browser), with the address of the network's first query and
// the ASN, AS organisation and country that one snapshot of the IP intelligence sources gives for
// it, each null when unknown. sources lists that snapshot's sources.
func (s *Service) resolverNetworks(dns []any) (networks []any, sources any) {
	lookup, from := s.cfg.IPIntel, []ipintel.SourceInfo{}
	if sn, ok := lookup.(ipSnapshotter); ok {
		snap := sn.Snapshot()
		lookup, from = snap, snap.Sources()
	}
	seen := map[netip.Prefix]bool{}
	networks = []any{}
	for _, o := range dns {
		obs, _ := o.(map[string]any)
		if kind, _ := obs["type"].(string); kind != "query" {
			continue
		}
		resolver, _ := obs["resolver"].(string)
		addr, isIP := hostOf(resolver)
		if !isIP {
			continue
		}
		addr = addr.WithZone("")
		network := queryNetwork(addr)
		if seen[network] {
			continue
		}
		seen[network] = true
		entry := map[string]any{"network": network.String(), "address": addr.String(), "asn": nil, "asOrg": nil, "country": nil}
		if lookup != nil {
			r, err := lookup.Lookup(addr) // a source that failed leaves its fields null
			if err != nil {
				s.log.Warn("look up a resolver network", "network", network, "err", err)
			}
			if r.ASN != nil {
				entry["asn"] = *r.ASN
			}
			if r.ASOrg != nil {
				entry["asOrg"] = *r.ASOrg
			}
			if r.Country != nil {
				entry["country"] = countryCode(strings.ToUpper(*r.Country))
			}
			if _, pinned := s.cfg.IPIntel.(ipSnapshotter); !pinned && len(from) == 0 {
				from = r.Sources
			}
		}
		networks = append(networks, entry)
	}
	return networks, asJSON(from)
}

// serverRecords builds network/signals.jsonl in registry order. Per-connection signals carry the
// fields of their primary connection (the first in network/connections.jsonl order that has the
// capture) at the top level of raw, as the registry declares them, plus "connections": the same
// fields for every connection, each with its connId and at most MaxConnEntryBytes. net.ip.intel is
// the lookup recorded when the connection was accepted, or without IP intelligence sources the
// fields of the address alone. W4's probe signals follow docs/proposals/W4-contract.md §2.
func (s *Service) serverRecords(conns []connEvidence, byKind map[string][]store.Observation, nonces []string) ([]ServerRecord, error) {
	perConn := map[string][]map[string]any{}
	add := func(id, connID string, entry map[string]any) {
		entry["connId"] = connID
		perConn[id] = append(perConn[id], boundEntry(entry))
	}
	var correlation []any
	var quic []any
	for _, c := range conns {
		d, id := c.derived, c.rec.ID
		var outcome, ipIntel map[string]any
		var tcpInfo []any
		for _, o := range c.rec.Observations {
			switch o.Kind {
			case ipintel.Kind:
				if ipIntel == nil {
					ipIntel = observationData(o)
				}
			case store.ObservationTLS:
				if data := observationData(o); data["error"] == nil {
					outcome = data
				}
			case store.ObservationRTT:
				tcpInfo = append(tcpInfo, observationData(o))
			}
		}
		entry := map[string]any{
			"connId": id, "transport": c.rec.Transport, "listener": c.rec.Listener, "local": c.rec.Local,
			"remote": c.rec.Remote, "acceptedAt": formatTime(c.rec.AcceptedAt), "sessions": asJSON(c.rec.Sessions),
		}
		if c.rec.SessionsOmitted {
			entry["sessionsOmitted"] = true
		}
		correlation = append(correlation, entry)
		if ipIntel == nil {
			if remote, err := netip.ParseAddrPort(c.rec.Remote); err == nil {
				ipIntel = asObject(ipintel.Basic(remote.Addr()))
			}
		}
		if ipIntel != nil {
			add(ipintel.Signal, id, ipIntel)
		}
		if d.TCP != nil {
			e := asObject(d.TCP.SYN)
			e["synCount"] = d.TCP.SYNCount
			add("net.tcp.syn", id, e)
		}
		if d.TLS != nil {
			e := asObject(d.TLS.ClientHello)
			e["records"] = asJSON(d.TLS.Records)
			if d.TLS.RecordsOmitted > 0 {
				e["recordsOmitted"] = d.TLS.RecordsOmitted
			}
			add("net.tls.clienthello", id, e)
			ch := d.TLS.ClientHello
			res := map[string]any{
				"sessionIdLength": ch.SessionIDLength, "sessionTicketLength": ch.SessionTicketLength,
				"pskIdentities": asJSON(ch.PSKIdentities), "earlyData": ch.EarlyData,
				"resumed": nil, "tlsVersion": nil, "cipherSuite": nil, "alpn": nil,
			}
			if outcome != nil {
				res["resumed"], res["tlsVersion"], res["cipherSuite"], res["alpn"] = outcome["resumed"], outcome["version"], outcome["cipherSuite"], outcome["alpn"]
			}
			add("net.tls.resumption", id, res)
		}
		if d.HTTP2 != nil {
			add("net.http2.frames", id, asObject(d.HTTP2))
		}
		switch {
		case d.HTTP1 != nil:
			pairs := make([]any, len(d.HTTP1.Headers))
			for i, h := range d.HTTP1.Headers {
				pairs[i] = []any{validText(h.Name), validText(h.Value)}
			}
			add("net.http.headers", id, map[string]any{
				"protocol": validText(d.HTTP1.Proto), "method": validText(d.HTTP1.Method), "target": validText(d.HTTP1.Target),
				"headers": pairs, "lineEnding": d.HTTP1.LineEnding, "complete": d.HTTP1.Complete,
			})
		case d.HTTP2 != nil && d.HTTP2.Headers != nil:
			pairs := make([]any, len(d.HTTP2.Headers.Fields))
			var method, target any
			for i, f := range d.HTTP2.Headers.Fields {
				pairs[i] = []any{validText(f.Name), validText(f.Value)}
				switch f.Name {
				case ":method":
					method = validText(f.Value)
				case ":path":
					target = validText(f.Value)
				}
			}
			add("net.http.headers", id, map[string]any{
				"protocol": "h2", "method": method, "target": target, "headers": pairs,
				"lineEnding": nil, "complete": d.HTTP2.Headers.Complete,
			})
		}
		if len(tcpInfo) > 0 || outcome != nil {
			var handshake any
			if outcome != nil {
				handshake = outcome["handshakeUs"]
			}
			if tcpInfo == nil {
				tcpInfo = []any{}
			}
			add("net.rtt", id, map[string]any{"tcpInfo": tcpInfo, "handshakeUs": handshake})
		}
		for _, cp := range c.rec.Captures {
			if cp.Kind == store.CaptureQUICInitial {
				quic = append(quic, map[string]any{"connId": id, "meta": asJSON(cp.Meta)})
			}
		}
	}

	raws := map[string]map[string]any{}
	for id, entries := range perConn {
		raw := maps.Clone(entries[0])
		list := make([]any, len(entries))
		for i, e := range entries {
			list[i] = e
		}
		raw["connections"] = list
		raws[id] = raw
	}
	if len(correlation) > 0 {
		raws["storage.session-correlation"] = map[string]any{"connections": correlation, "nonces": asJSON(nonces)}
	}
	if len(quic) > 0 {
		raws["net.http3.quic"] = map[string]any{"connections": quic}
	}
	observations := func(kind string) []any {
		list := make([]any, len(byKind[kind]))
		for i, o := range byKind[kind] {
			list[i] = observationData(o)
		}
		return list
	}
	if len(byKind[store.ObservationSTUN]) > 0 {
		raws["media.ice"] = map[string]any{"observations": observations(store.ObservationSTUN)}
	}
	if len(byKind[store.ObservationDNS]) > 0 {
		dns := observations(store.ObservationDNS)
		networks, sources := s.resolverNetworks(dns)
		raws["net.dns.resolver"] = map[string]any{"observations": dns, "resolverNetworks": networks, "sources": sources}
	}
	if raw := firstPartyRecord(observations(FirstPartyKind)); raw != nil {
		raws["storage.persistence-audit"] = raw
	}
	if loads := observations("css-probes"); len(loads) > 0 {
		first, _ := loads[0].(map[string]any)
		raws["css.nojs-probes"] = map[string]any{"catalog": first["catalog"], "version": first["version"], "loads": loads}
	}

	var out []ServerRecord
	for _, m := range contract.Signals {
		if raw, ok := raws[m.ID]; ok {
			out = append(out, ServerRecord{ID: m.ID, V: m.Version, Ctx: "server", OK: true, Raw: raw})
		}
	}
	return out, nil
}
