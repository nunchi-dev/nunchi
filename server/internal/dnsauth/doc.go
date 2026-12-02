// Package dnsauth is the authoritative DNS server for per-session resolver probes (resolver IP,
// ECS, DNSSEC validation). Registry: net.dns.resolver (N8). Track W4.
//
// The page loads http(s)://[<label>.]<token>.r.<zone>/p.gif, where <token> is the session's probe
// token and the optional <label> is a per-load cache buster. The visitor's resolver asks this
// server for the name; every such query is recorded raw with the resolver address, transport,
// EDNS options (ECS decoded), flags and the query name exactly as received (0x20 case pattern).
// FetchHandler records the HTTP side of the same probe (client address), so the bundle shows
// which resolver served which client. Both go to network/dns.jsonl under the probe token.
//
// Queries outside the zone are refused; the server never recurses.
package dnsauth
