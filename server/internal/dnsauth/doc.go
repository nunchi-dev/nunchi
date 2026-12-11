// Package dnsauth is the authoritative DNS server for per-session resolver probes (resolver IP,
// ECS, DNSSEC validation). Registry: net.dns.resolver (N8). Track W4.
//
// The page loads https://<nonce label>-<tag>.r.<zone>/r.gif?t=<fetch tag> (Server.ProbeURL), where
// <nonce label> carries the page nonce (probe.Label), <tag> is its DNS channel tag and <fetch tag>
// its fetch channel tag (probe.Tag). The DNS tag keeps a nonce learnt elsewhere from making DNS
// records and this plaintext name from being used on the CSS channel; the fetch tag travels inside
// HTTPS only, so someone who saw the name in DNS cannot make the fetch. Every page has its own
// nonce, so resolver caches never hide the query, and a wildcard certificate for *.r.<zone> covers
// the name. Names with extra leading labels (<label>.<nonce label>-<tag>.r.<zone>) are answered and
// recorded too, but a wildcard certificate does not cover them, so they only suit plain-HTTP labs;
// the browser's own question about a URL with a port (_8443._https.<name>) is recorded apart.
// Names without a valid tag are answered NXDOMAIN, and fetches without the fetch tag get 404,
// without a store lookup.
//
// The visitor's resolver asks this server for the name; every query for a nonce the probe gate
// admits (issued within the probe window and not consumed by a payload, see probe.Gate) is
// recorded, within the nonce's budget, raw with the resolver address, transport, EDNS options (ECS
// decoded), flags and the query name exactly as received (0x20 case pattern). The fetch handler
// (RegisterRoutes) records the HTTP side of the same probe with its connection id, within a budget
// of its own, so the bundle shows which resolver served which client. Both are "dns" observations
// (network/dns.jsonl) in the evidence store's series of the nonce's DNS observations
// (store.SeriesRecorder).
//
// DNS observations are not authenticated. The probe name travels in plaintext, so the visitor's
// resolver, and anyone who sees the query on its way, can send more queries for it, with any ECS,
// until the nonce closes: only the first observations are known to come from the visitor's own
// resolution. The store numbers a nonce's DNS observations in the order it takes them
// (Query.Seq) and records its queries from at most 8 resolver networks (/24, /48), for all
// instances together; no probe process keeps either, so neither a restart nor queries for other
// names can reset them, and only queries the gate admits count. A query is answered once the store
// has taken it, or has not within a second, so the fetch that an answer brings is numbered after
// its query. The analysis draws no conclusion
// about the resolver when the queries came from several operators. An observer that sees the name
// first could still use up the budgets or the networks, so that the resolver's queries go
// unrecorded; a query that goes unrecorded leaves a refusal mark (Refused), which is tried for
// about 30 s while the store fails, and nothing is concluded about a probe that has one. So an
// observer can withhold a conclusion, not turn it (docs/proposals/W4-contract.md, "Exposure"). A name whose
// nonce the store fails to judge gets SERVFAIL, so that the resolver asks again. The fetch
// carries a tag of its own and cannot be made from the DNS view; its record keeps the path
// without that tag.
//
// New returns a module for nunchi-server (Name, Run, RegisterRoutes); Serve runs it on given
// sockets. Queries outside the zone are refused; the server never recurses.
package dnsauth
