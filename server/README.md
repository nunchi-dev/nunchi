# server

Go capture front server (module `github.com/nunchi-dev/nunchi/server`).

It must terminate TCP and TLS itself: behind a TLS-terminating CDN or load balancer the TCP, TLS and
HTTP/2 fingerprints would be the proxy's. See the plan, sections 6 and 8.

| Package | Responsibility | Track |
| --- | --- | --- |
| `cmd/nunchi-server` | entry point and flags; runs the probes and serves the demo page | W3 |
| `cmd/nunchi-probes` | the probes on their own, for the probe lab (`deploy/probes`) | W4 |
| `internal/contract` | payload and bundle types, generated registry constants | W0 |
| `internal/syncap` | TCP SYN capture (eBPF / AF_PACKET), p0f and JA4T | W3 |
| `internal/tlscap` | raw ClientHello capture before TLS termination; JA3, JA3N, JA4 | W3 |
| `internal/h2cap` | HTTP/2 preface and frame capture; Akamai fingerprint | W3 |
| `internal/h1cap` | raw HTTP/1.1 request bytes; header order; JA4H | W3 |
| `internal/rtt` | TCP_INFO and WebSocket round-trip measurements | W3 |
| `internal/ingest` | `/collect` endpoint, payload validation, session correlation | W3 |
| `internal/bundle` | evidence-bundle writer, Merkle root, optional signing | W3 |
| `internal/probe` | what the probes share: nonces, tags, budgets, limits of a network | W4 |
| `internal/quiccap` | QUIC Initial capture and HTTP/3 | W4 |
| `internal/stun` | STUN/TURN server for ICE candidates and NAT behaviour | W4 |
| `internal/dnsauth` | authoritative DNS for resolver probes | W4 |
| `internal/cssprobe` | endpoints that decode CSS-only probe loads | W4 |

```sh
go vet ./...
go test ./...
go run ./cmd/nunchi-server -version
```

[`deploy/README.md`](../deploy/README.md) starts it with Docker Compose.

## The probes

Each probe is off until its flags turn it on. All of them record in the evidence store, under the
page nonce that they receive: the store takes an observation only while the nonce's probe window
runs, and what it took is kept, sealed and deleted with the session.

| Probe | Flags | Signal |
| --- | --- | --- |
| STUN/TURN | `-stun-listen`, `-stun-public` | `media.ice` |
| Resolver probe | `-dns-listen`, `-dns-zone`, `-dns-a`, `-dns-static`, `-dns-cname`, `-dns-fetch-port` | `net.dns.resolver` |
| CSS-only probes | `-css-catalog` | `css.nojs-probes` |
| HTTP/3 | `-h3-listen`, `-h3-public-port` | `net.http3.quic` |

- **Secret.** One secret signs the TURN credentials, the probe names and the probe URLs. It comes
  from `-probe-secret-file` or `NUNCHI_PROBE_SECRET`, never from the command line. Without either,
  the server draws one at start. That is enough for one process; several that serve the same
  visitors need the same one.
- **Start.** Flags that cannot work together stop the server at start: a probe without an address
  that a browser can reach, a certificate that does not cover the resolver probe's hosts, a port
  that is taken.
- **Failure.** A listener or a probe that ends while the server runs ends the whole server, with
  exit code 1 and an error that names it. Reports without its evidence would look like browsers
  that did not answer it. What starts the server again (Compose, systemd) is the operator's.
- **Plans.** A plan carries the ICE servers when it asks for `media.ice`, and the resolver and CSS
  probe URLs when it is the full plan of a session's first run; none once its nonce can no longer
  probe.

### What bounds each probe

A network is a client's /24 (IPv4) or /48 (IPv6). These hold besides the budgets of a nonce and a
session ([capture server API](../docs/specs/server-api.md#nonces)) and what bounds the API.

| What | Bounded by | Past it |
| --- | --- | --- |
| STUN datagrams | 12,000 a minute from a network; an answer is at most five times its request | dropped unread |
| STUN records on their way | 512 of a network, 4,096 in all; 16,384 requests that wait for their page's credentials | dropped, and counted in the log of the module |
| TURN | every allocation is refused (486): nothing is relayed | |
| DNS queries over UDP | 6,000 whole answers a minute for a network; 64 queries of it wait for the store at once, of 256. What is no query counts for nothing | truncated answers, no longer than their queries. The log counts those that the store was too slow for |
| DNS over TCP | 16 connections of a network, 128 in all, for 30 s and 64 queries each; 24,000 queries a minute of a network, whatever it sends over UDP | closed |
| DNS answers | the zone alone; any other name is refused, and nothing is asked elsewhere. Over UDP at most three times as long as their queries, and longer at all only for a probe name, for nothing, or with up to four addresses | truncated: a resolver asks again over TCP |
| HTTP/3 connections | a QUIC Retry before anything is done for a client; then those of the network over TCP and QUIC together: 1,536 open, 2,400 a minute | refused; browsers use TCP |
| HTTP/3 handshakes | 12,000 datagrams a minute from a network | dropped |
| HTTP/3 requests | as over TCP: 100 at a time on a connection, 64 KiB of header in 10 s, 60 s each, 256 KiB unread; a connection ends after 30 s without one; no 0-RTT | |
| `/cp/` and the resolver probe's resource | 60,000 requests a minute from a network, 4 KiB each of the 64 MiB that its requests hold at once | 429 |
| Observations that are stored | of the sessions that a network started: 30,000 a minute, 128 MiB an hour | refused, and counted in the bundle's `network/dropped.json` |
| What is kept for 30 days | of those sessions whose visitors opted in, all that they have in the store: 128 MiB in 30 days | opt-ins and payloads are refused: 429; connections lose their captures |
| Captures of QUIC connections | with those of a network over TCP: 256 MiB an hour, of which a first flight takes eight times its size, since the memory of the store keeps it | not stored; the connection says so |
| First flights that wait for a connection | 64 of a network, 2,048 in all, about 35 KB each | evicted: the connection has no capture |
| Files of `-site` | a request of the API's 12,000 a minute; read at start, 128 MiB in all | 429 |

A UDP source is not proven, so a flood with a network's forged addresses uses up that network's
share of a probe: its visitors then have no STUN or HTTP/3 evidence for the rest of the minute, and
its resolvers are told to ask over TCP, where forged addresses count for nothing. Keep the page's
own host out of the probe zone: a resolver that does not go on over TCP would lose it too.
