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
// recorded too, but a wildcard certificate does not cover them, so they only suit plain-HTTP labs.
// Names without a valid tag are answered NXDOMAIN, and fetches without the fetch tag get 404,
// without a store lookup.
//
// The visitor's resolver asks this server for the name; every query for a nonce the probe gate
// admits (issued within the probe window and not consumed by a payload, see probe.Gate) is
// recorded, within the nonce's budget, raw with the resolver address, transport, EDNS options (ECS
// decoded), flags and the query name exactly as received (0x20 case pattern). The fetch handler
// (RegisterRoutes) records the HTTP side of the same probe with its connection id, within a budget
// of its own, so the bundle shows which resolver served which client. Both are "dns" observations
// (network/dns.jsonl) recorded with store.Recorder.ObserveNonce.
//
// New returns a module for nunchi-server (Name, Run, RegisterRoutes); Serve runs it on given
// sockets. Queries outside the zone are refused; the server never recurses.
package dnsauth
