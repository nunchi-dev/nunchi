// Package dnsauth is the authoritative DNS server for per-session resolver probes (resolver IP,
// ECS, DNSSEC validation). Registry: net.dns.resolver (N8). Track W4.
//
// The page loads https://<nonce label>.r.<zone>/r.gif, where <nonce label> carries the page nonce
// (probe.Label). Every page has its own nonce, so resolver caches never hide the query, and a
// wildcard certificate for *.r.<zone> covers the name. Names with extra leading labels
// (<label>.<nonce label>.r.<zone>) are answered and recorded too, but a wildcard certificate does
// not cover them, so they only suit plain-HTTP labs. The visitor's resolver asks this server for
// the name; every query for a nonce the store knows is recorded raw with the
// resolver address, transport, EDNS options (ECS decoded), flags and the query name exactly as
// received (0x20 case pattern). The fetch handler (RegisterRoutes) records the HTTP side of the
// same probe with its connection id, so the bundle shows which resolver served which client. Both
// are "dns" observations (network/dns.jsonl) recorded with store.Recorder.ObserveNonce.
//
// New returns a module for nunchi-server (Name, Run, RegisterRoutes); Serve runs it on given
// sockets. Queries outside the zone are refused; the server never recurses.
package dnsauth
