package ingest

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"maps"
	"net/netip"
	"slices"
	"sort"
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
// network/signals.jsonl, in canonical JSON. A session binds at most MaxSessionConns connections,
// and a record lists each once and its primary once more, so the file stays far below the 64 MiB
// of a bundle file (docs/specs/evidence-bundle.md, "Limits on bundle files").
const MaxConnEntryBytes = 16 << 10

// boundEntry makes a connection's entry fit MaxConnEntryBytes. A request may carry many cookies,
// each a header field of its own over HTTP/2, so the header lists of net.http2.frames and
// net.http.headers are cut first (cutFrames, cutHeaders): what the fingerprints read, such as
// SETTINGS and the pseudo-header order, always stays. An entry that is larger still takes its
// digest form {connId, $digest, bytes}: the SHA-256 and size of its canonical form before any
// cut, whose bytes the capture files keep.
func boundEntry(id string, entry map[string]any) map[string]any {
	canon, err := canonjson.Marshal(entry)
	if err != nil || len(canon) <= MaxConnEntryBytes {
		return entry // an entry that does not encode fails the seal, which reports it
	}
	// keep returns the entry with the first n items of its header lists, which hold at most most.
	var keep func(n int) map[string]any
	var most int
	switch id {
	case "net.http2.frames":
		keep, most = cutFrames(entry)
	case "net.http.headers":
		keep, most = cutHeaders(entry)
	}
	fits := func(n int) bool {
		canon, err := canonjson.Marshal(keep(n))
		return err == nil && len(canon) <= MaxConnEntryBytes
	}
	if most > 0 && fits(0) {
		// The largest n that fits: every item makes the entry larger.
		return keep(sort.Search(most, func(n int) bool { return !fits(n + 1) }))
	}
	sum := sha256.Sum256(canon)
	return map[string]any{"connId": entry["connId"], "$digest": hex.EncodeToString(sum[:]), "bytes": len(canon)}
}

// isDigested reports whether an entry has its digest form.
func isDigested(entry map[string]any) bool {
	_, digested := entry["$digest"]
	return digested
}

// cutFrames cuts the decoded header block of a net.http2.frames entry: keep(n) holds the first n
// fields and the first n representations, and counts the others in fieldsOmitted and
// representationsOmitted.
func cutFrames(entry map[string]any) (keep func(n int) map[string]any, most int) {
	headers, _ := entry["headers"].(map[string]any)
	fields, _ := headers["fields"].([]any)
	reps, _ := headers["representations"].([]any)
	return func(n int) map[string]any {
		h := maps.Clone(headers)
		cutList(h, "fields", "fieldsOmitted", fields, n)
		cutList(h, "representations", "representationsOmitted", reps, n)
		out := maps.Clone(entry)
		out["headers"] = h
		return out
	}, max(len(fields), len(reps))
}

// cutHeaders cuts the header list of a net.http.headers entry, its cookies first: they are what
// makes it large, and no reader hashes them, while browsers send other headers after them. Over
// HTTP/2, where each cookie is a field of its own, the last cookies go, and over HTTP/1 the end of
// the Cookie header's value (cookieBytesOmitted). Only when no cookie is left do headers go, from
// the end of the list. headersOmitted counts the headers left out, and the entry is then not
// complete. keep(n) cuts the entry to n steps of most.
func cutHeaders(entry map[string]any) (keep func(n int) map[string]any, most int) {
	headers, _ := entry["headers"].([]any)
	isCookie := func(h any) bool {
		pair, _ := h.([]any)
		name, _ := pair[0].(string)
		return strings.EqualFold(name, "cookie")
	}
	fields := entry["protocol"] == "h2" // a cookie is a step as a field, or with each byte
	cookies, others := 0, len(headers)
	for _, h := range headers {
		if !isCookie(h) {
			continue
		}
		if fields {
			cookies, others = cookies+1, others-1
		} else {
			value, _ := h.([]any)[1].(string)
			cookies += len(value)
		}
	}
	return func(n int) map[string]any {
		drop := cookies + others - n
		cut, rest := min(drop, cookies), max(drop-cookies, 0)
		left := make([]any, 0, len(headers))
		shortened := 0 // bytes of Cookie values
		for _, h := range slices.Backward(headers) {
			if cut == 0 || !isCookie(h) {
				left = append(left, h)
				continue
			}
			if fields {
				cut--
				continue
			}
			pair := h.([]any)
			value, _ := pair[1].(string)
			end := max(len(value)-cut, 0)
			for end > 0 && !utf8.RuneStart(value[end]) {
				end--
			}
			cut -= min(cut, len(value)-end)
			shortened += len(value) - end
			left = append(left, []any{pair[0], value[:end]})
		}
		slices.Reverse(left)
		left = left[:len(left)-min(rest, len(left))]
		out := maps.Clone(entry)
		out["headers"], out["complete"] = left, false
		if gone := len(headers) - len(left); gone > 0 {
			before, _ := num(entry, "headersOmitted")
			out["headersOmitted"] = int(before) + gone
		}
		if shortened > 0 {
			out["cookieBytesOmitted"] = shortened
		}
		return out
	}, cookies + others
}

// cutList sets a member of obj to the first n items of list and adds the others to the count
// that obj has in omitted. It reports whether there were any.
func cutList(obj map[string]any, name, omitted string, list []any, n int) bool {
	if n >= len(list) {
		return false
	}
	before, _ := num(obj, omitted)
	obj[name], obj[omitted] = list[:n], int(before)+len(list)-n
	return true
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
// fields for every connection, each with its connId and at most MaxConnEntryBytes. An entry in
// digest form counts as not observed: it is never the primary one, and a signal that has no other
// entry has no record. net.ip.intel is
// the lookup recorded when the connection was accepted, or without IP intelligence sources the
// fields of the address alone. W4's probe signals follow docs/proposals/W4-contract.md §2.
func (s *Service) serverRecords(conns []connEvidence, byKind map[string][]store.Observation, nonces []string) ([]ServerRecord, error) {
	perConn := map[string][]map[string]any{}
	add := func(id, connID string, entry map[string]any) {
		entry["connId"] = connID
		perConn[id] = append(perConn[id], boundEntry(id, entry))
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
			headers := map[string]any{
				"protocol": "h2", "method": method, "target": target, "headers": pairs,
				"lineEnding": nil, "complete": d.HTTP2.Headers.Complete,
			}
			if omitted := d.HTTP2.Headers.FieldsOmitted; omitted > 0 { // h2cap cut them
				headers["headersOmitted"], headers["complete"] = asJSON(omitted), false
			}
			add("net.http.headers", id, headers)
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
		// One entry for each QUIC connection: the meta of its first flight and, once its control
		// stream came, of its settings. A connection that a capture's budget refused has one of the
		// two, or neither.
		conn := map[string]any{"connId": id}
		for _, cp := range c.rec.Captures {
			switch cp.Kind {
			case store.CaptureQUICInitial:
				conn["meta"] = asJSON(cp.Meta)
			case store.CaptureHTTP3Settings:
				conn["settings"] = asJSON(cp.Meta)
			}
		}
		if len(conn) > 1 {
			quic = append(quic, conn)
		}
	}

	raws := map[string]map[string]any{}
	for id, entries := range perConn {
		primary := slices.IndexFunc(entries, func(e map[string]any) bool { return !isDigested(e) })
		if primary < 0 {
			continue
		}
		raw := maps.Clone(entries[primary])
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
