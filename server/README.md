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
| `internal/rtt` | Kernel TCP statistics (Linux, macOS, Windows) and WebSocket round-trip measurements | W3 |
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
| STUN/TURN | `-stun-listen`, `-stun-public`; TURN over TCP and TLS `-turn-tcp-listen`, `-turn-tcp-public`, `-turn-tls-listen`, `-turn-tls-public` | `media.ice` |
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
| Captures of QUIC connections | with those of a network over TCP: 256 MiB an hour, of which a first flight and the HTTP/3 SETTINGS take eight times their size, since the memory of the store keeps them | not stored; the connection says so |
| HTTP/3 SETTINGS watches | 256 of a network, 512 in all, for 10 s each; one holds at most about 24 KB (8 streams of 2.25 KB, 4 datagrams that wait for its keys) | the oldest goes: its connection has no SETTINGS |
| First flights that wait for a connection | 64 of a network, 2,048 in all, about 35 KB each | evicted: the connection has no capture |
| Files of `-site` | a request of the API's 12,000 a minute; read at start, 128 MiB in all | 429 |

A UDP source is not proven, so a flood with a network's forged addresses uses up that network's
share of a probe: its visitors then have no STUN or HTTP/3 evidence for the rest of the minute, and
its resolvers are told to ask over TCP, where forged addresses count for nothing. Keep the page's
own host out of the probe zone: a resolver that does not go on over TCP would lose it too.

## Telemetry

The server exports metrics and traces of its own work with OpenTelemetry (plan §10.5) when the
standard `OTEL_*` environment variables ask for it. Without them it exports nothing, opens no
connection and starts no goroutine for it.

| Variable | Effect |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | A collector that takes OTLP over HTTP, such as `http://collector:4318`: traces and metrics go there |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | The same for one signal, as a full URL (`…/v1/traces`, `…/v1/metrics`) |
| `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER` | `otlp` exports the signal, to `http://localhost:4318` without an endpoint; `none` turns it off |
| `OTEL_SDK_DISABLED` | `true` turns both off |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | Only `http/protobuf`; anything else, gRPC included, stops the server at start |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | Which traces are kept: every one by default. A busy server wants `parentbased_traceidratio` and a ratio such as `0.01` |

The values of the variables are read without regard to case (`OTLP`, `HTTP/PROTOBUF`).
The exporters also read the other standard variables, each with its `_TRACES_` or `_METRICS_` form
over the general one: `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_COMPRESSION` (`gzip` or
`none`), `OTEL_EXPORTER_OTLP_TIMEOUT` (milliseconds, 10 000 by default),
`OTEL_EXPORTER_OTLP_CERTIFICATE`, `OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE` and
`OTEL_EXPORTER_OTLP_CLIENT_KEY`, and `OTEL_SERVICE_NAME` (default `nunchi-server`),
`OTEL_RESOURCE_ATTRIBUTES`, `OTEL_METRIC_EXPORT_INTERVAL`. A value that the traces exporter cannot use
stops the server at start. An exporter that cannot reach its collector tries again for a while,
logs it at most once a minute and drops what it could not send; the server goes on. When the server
stops, it sends what it still holds with one request of each signal, side by side, for 5 seconds
at most.

The spans go out by a small OTLP/HTTP exporter of the server's own, so that gRPC and its gateway,
which the SDK's exporter brings, stay out of the binary: it is about 21.5 MB (17.4 MB without
telemetry, 34.4 MB with the SDK's exporter).

What is exported:

- **Requests** of the API and of the admin listener, over HTTP/1.1, HTTP/2 and HTTP/3: a span for
  each, named by its route (`POST /collect`), and `http.server.request.duration` and
  `http.server.active_requests`, with the method, the route, the status, the protocol version and
  `nunchi.listener` (`api` or `admin`).
- **Redis** commands and pipelines: `db.client.operation.duration` by command name, and a span for
  each under the request that made it. A missing key and the `NOSCRIPT` that a script which Redis
  does not hold yet is answered with (the client loads it then) are not errors.
- **The front server**: `nunchi.front.connections.active`, `.opened` and `.refused`, and
  `nunchi.front.captures.refused`, the connections and captures that the limits of a network
  refused, each with `network.transport`: `tcp` for HTTP/1.1 and HTTP/2, `udp` for HTTP/3. Every
  connection served counts, also one that is not recorded (the probe host's, or any while the
  store is full or down).
- **TURN over TCP and TLS**: `nunchi.turn.connections.active`, `.opened` and `.refused`, the
  connections of the STUN/TURN probe's stream listeners and those that the limits of a network or
  of the probe refused, each with `nunchi.turn.transport`: `tcp` or `tls`.
- **The Go runtime**: `go.goroutine.count`, `go.memory.used`, `go.memory.gc.goal`.

Nothing of a visitor goes into it: no address, port, User-Agent, URL path or query, header, session
id, nonce, digest, or Redis key or argument. A visitor's `traceparent` header is not read, so a
request's trace always starts in the server. What the server exports names only routes, status
codes and command names, beside the resource attributes of the host that it runs on.
