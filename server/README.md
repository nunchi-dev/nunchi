# server

Go capture front server (module `github.com/nunchi-dev/nunchi/server`).

It must terminate TCP and TLS itself: behind a TLS-terminating CDN or load balancer the TCP, TLS and
HTTP/2 fingerprints would be the proxy's. See the plan, sections 6 and 8.

| Package | Responsibility | Track |
| --- | --- | --- |
| `cmd/nunchi-server` | entry point and flags | W3 |
| `internal/contract` | payload and bundle types, generated registry constants | W0 |
| `internal/syncap` | TCP SYN capture (eBPF / AF_PACKET), p0f and JA4T | W3 |
| `internal/tlscap` | raw ClientHello capture before TLS termination; JA3, JA3N, JA4 | W3 |
| `internal/h2cap` | HTTP/2 preface and frame capture; Akamai fingerprint | W3 |
| `internal/h1cap` | raw HTTP/1.1 request bytes; header order; JA4H | W3 |
| `internal/rtt` | TCP_INFO and WebSocket round-trip measurements | W3 |
| `internal/ingest` | `/collect` endpoint, payload validation, session correlation | W3 |
| `internal/bundle` | evidence-bundle writer, Merkle root, optional signing | W3 |
| `internal/quiccap` | QUIC Initial and HTTP/3 settings capture | W4 |
| `internal/stun` | STUN/TURN server for ICE candidates and NAT behaviour | W4 |
| `internal/dnsauth` | authoritative DNS for resolver probes | W4 |
| `internal/cssprobe` | endpoints that decode CSS-only probe loads | W4 |

```sh
go vet ./...
go test ./...
go run ./cmd/nunchi-server -version
```
