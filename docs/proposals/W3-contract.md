# W3 contract proposal: server capture

- Track: W3 (server capture), umbrella pull request from `track/w3-server-capture`
- Status: proposal. Contracts (`registry/`, `schemas/`, `docs/specs/`, generated code, `.github/`,
  root configuration) belong to the integration owner. This file lists the interfaces other tracks
  can build on today and the exact contract changes W3 asks for. Sections 3 to 8 are change requests.

## 1. Extension points for probe modules (W4)

Committed in `server/internal/store/types.go` and `server/cmd/nunchi-server/modules.go`.

- **Recorder** (`store.Recorder`): the only dependency a probe module needs. `*store.Store`
  implements it; `nunchi-server` passes it to each module's constructor.

  | Method                                                  | Use                                                                                                         |
  | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
  | `OpenConn(ctx, store.Conn)`                             | register a connection you terminate yourself (QUIC: `Transport: "quic"`)                                     |
  | `AddCapture(ctx, connID, kind, mediaType, bytes, meta)` | store raw bytes of a connection; content goes to the content-addressed blob store                            |
  | `ObserveConn(ctx, connID, obs)`                         | structured per-connection record                                                                             |
  | `BindConn(ctx, connID, sid)`                            | link a connection to the session whose request it carried (sid cookie of an HTTP/3 request)                  |
  | `ObserveNonce(ctx, nonce, obs)`                         | record a probe hit that carried a page nonce (DNS label, TURN username); joins the session when it is known |
  | `ObserveSession(ctx, sid, obs)`                         | record a probe hit for a known session (CSS probe request with the sid cookie)                               |
  | `NonceSession(ctx, nonce)`                              | resolve a nonce to its session                                                                               |

- **Observation** (`store.Observation`): `{kind, signal, at, connId?, nonce?, data}`, `data` one JSON
  object. Each kind `K` (`^[a-z0-9][a-z0-9-]{0,31}$`, not `connections`) becomes
  `network/K.jsonl`, one observation per line. Kinds in use: `tls`, `rtt` (W3); reserved for W4:
  `dns`, `stun`. W4 defines the fields of `data` for its kinds; `signal` names the registry entry
  (`net.dns.resolver`, `media.ice`, `css.nojs-probes`, `net.http3.quic`) and puts it in
  `manifest.collectors`.
- **QUIC**: quiccap records `store.CaptureQUICInitial` (Initial CRYPTO data and transport parameters)
  and, so that the shared adapters compute JA4 with the `q` prefix, also the reassembled
  ClientHello message as `store.CaptureTLSClientHello` on the same `Transport: "quic"` connection.
- **Module wiring** (`cmd/nunchi-server/modules.go`): a module implements `Runner` (`Run(ctx) error`,
  own listeners) and/or `RouteRegistrar` (`RegisterRoutes(*http.ServeMux)`). W4 exports a constructor
  per package, for example `stun.New(cfg stun.Config, rec store.Recorder) (*stun.Server, error)`; W3
  adds flags and the call in `main.go` (the marked place in `serve`). `quiccap.New` additionally
  takes the front server's `*tls.Config` and `http.Handler`.
- **Request context**: every HTTP request of the front server carries its connection id
  (`store.ConnIDFrom(r.Context())`); quiccap sets it with `store.WithConnID` for HTTP/3 requests.

## 2. Capture entry points for replay (W6)

Every capture module works on a `net.Conn` or on bytes, so connections rebuilt from pcapng drive
the same code as live traffic.

| Package                     | Entry point                                                         | Input                                                     |
| --------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------- |
| `cmd/nunchi-server/front`   | `(*Server).ServeConn(ctx, net.Conn, useTLS)`                        | a whole connection: the full capture and serving pipeline |
| `tlscap`                    | `ReadClientHello(io.Reader, max)`, `Peek(net.Conn, max)`            | client-to-server TCP stream                               |
| `tlscap`                    | `ParseClientHello(msg)`                                             | `network/tls-clienthello*.bin`                            |
| `h2cap`                     | `NewCapturer(max)` + `Write`, `Wrap(net.Conn, …)`, `ParsePreface`   | decrypted client stream; `network/h2-preface*.bin`        |
| `h1cap`                     | `NewCapturer(max)` + `Write`, `Wrap(net.Conn, …)`, `ParseRequest`   | client stream; `network/h1-request*.bin`                  |
| `syncap`                    | `ParseSYN(ipPacket)`, `IPPacket(linkType, frame)`, `ReadPCAPNG`     | packets; `network/syn.pcapng`                             |
| `netfp`                     | `ComputeAll(*Inputs)`, `Algorithms()`, `Adapters()`                 | parsed captures                                           |
| `netfp/labtest`             | `ClientConnection(pcapng)`, `ParseKeyLog`, `DecryptClient`          | lab pcapng and TLS 1.3 key log (test support)             |

## 3. Collection API (W1, W7): additions to `docs/specs/collect-payload.md`

All bodies are JSON; errors are `{"error": code, "detail": text}`. Responses carry
`Cache-Control: no-store`. Cross-origin calls are allowed for configured origins only, with
credentials (`Access-Control-Allow-Credentials: true`).

| Endpoint                | Request                                                                                                     | Responses                                                                                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /session`         | no body; the `nunchi_sid` cookie when the page already has a session                                        | `200 {sid, nonce, nonceExpiresAt, registryVersion}` and `Set-Cookie: nunchi_sid=<sid>; Path=/; HttpOnly; SameSite=Lax; Secure` (7 days); `429`                                      |
| `POST /plan`            | plan request (≤ 64 KiB, gzip allowed)                                                                         | `200` collection plan; rate-limited: `200` with `mode: none`, `reason: rate-limited`; `400 invalid-plan-request` or `env-digest-mismatch`; `403 unknown-nonce`; `409 nonce-reused`; `413` |
| `POST /collect`         | collect payload; gzip with `Content-Encoding: gzip` or detected by its magic bytes (sendBeacon cannot set headers) | `200 {status: "stored", payloadId, segment}`; `200 {status: "duplicate", payloadId}`; `400 invalid-payload` / `invalid-blob`; `403 unknown-nonce`; `409 nonce-reused`; `413 too-large`; `429` with `Retry-After` |
| `PUT /blobs/{sha256}`   | raw bytes of a blob sent with `encoding: upload` (≤ 16 MiB); session from the cookie or a `Nunchi-Sid` header | `201 {status: "stored"}`; `200 {status: "exists"}`; `400 digest-mismatch`; `403 no-session`; `413`; `429`                                                                           |
| `GET /conn`             | none                                                                                                        | `200` the decoded captures and fingerprints of the requesting connection (the demo's "what the site sees")                                                                         |

- The server issues sessions and nonces. With `-require-issued-nonce` (default on) a plan or payload
  whose nonce was not issued to its `sid` is rejected (`403`); a nonce issued to another session or
  used by another payload is a replay (`409`). Plans do not consume the nonce, payloads do.
- `envDigest` is recomputed from `env` (canonical JSON as `JSON.stringify` writes it); a mismatch is
  `400`, so SDK canonicalisation bugs surface immediately.
- Per-session limits are those of `docs/specs/dedup.md`; per-prefix limits (IPv4 /24, IPv6 /48)
  default to 600 sessions, 1,200 plans and 2,400 payloads per minute.
- Size limits answer `413` before schema validation, so `maxItems` violations of `PAYLOAD_LIMITS` are
  `413`, not `400`. Uncompressed bodies may use the full 16 MiB; compressed bodies at most 4 MiB.

## 4. Evidence bundle (W5, W6): additions to `docs/specs/evidence-bundle.md`

| Path                                           | Content                                                                                                                                                                                       |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client/segments.jsonl`                        | one line per segment, in order: `{payloadId, receivedAt, connId?, signalCount, envelope}`; `envelope` is the payload without `signals` and without inline blob `data`; lines of `client/signals.jsonl` belong to segments in this order and count |
| `client/signals.jsonl`                         | each payload's `signals` elements with their original bytes (only insignificant whitespace removed), segment after segment                                                                    |
| `client/blobs/<sha256>.<ext>`                  | listed once the content has arrived (uploads may follow the payload); `occurrences` counts referencing payloads                                                                               |
| `network/connections.jsonl`                    | one line per connection bound to the session: `{connId, transport, listener, local, remote, acceptedAt, sessions, files: {kind: path}, synPackets: [index], captures: [{kind, sha256, mediaType, bytes, at, meta}]}` |
| `network/tls-clienthello.bin`, `-2.bin`, …     | distinct contents of one capture kind, numbered in order of first observation; identical contents share one file with `occurrences` (also `h2-preface`, `h1-request`, `quic-initial`)        |
| `network/syn.pcapng`                           | every SYN of the session (retransmissions included), raw IP link type, microsecond timestamps                                                                                                 |
| `network/<kind>.jsonl`                         | observations of that kind, oldest first: `tls` (handshake outcome: version, cipherSuite, alpn, serverName, resumed, echAccepted, handshakeUs), `rtt` (`TCP_INFO`), W4 kinds                    |
| `derived/fingerprints.json`                    | `{algorithms, connections: [{connId, transport, listener, tls: {records, clientHello}, http2, http1, tcp: {syn, synCount}, fingerprints: {id: {value, components, missing}}}]}`               |

- Capture `meta`: `tls-clienthello` has `{records: [{version, length}]}` (the record layout, from
  which `recordVersion` comes); `h2-preface` and `h1-request` have `{status}` (`complete`,
  `truncated`, `closed`); `syn` has `{linkType: "raw-ip", at}`.
- Manifest fields: `createdAt` is the session start, so rebuilds are byte-identical;
  `consentLevel`, `sdk` and `registryVersion` come from the latest segment (`T0` and the server's
  registry version for network-only bundles); `collectors` include the server-side signals present
  (`net.tls.clienthello`, `net.tls.resumption`, `net.http2.frames`, `net.http.headers`,
  `net.tcp.syn`, `net.rtt`, `storage.session-correlation` and W4 signals); `algorithms` are
  `ja3-v1`, `ja3n-v1`, `ja4-v1`, `peetprint-v1`, `akamai-h2-v1`, `p0f-v1`; `retainUntil` is set for
  every origin.
- `signature.keyId` is the first 16 hex characters of SHA-256 of the raw Ed25519 public key; keys are
  PKCS#8 PEM (`nunchi-server keygen`).
- Every assembled manifest is validated against `schemas/evidence-bundle.schema.json` before it is
  stored, and each accepted payload rebuilds the session's bundle.

## 5. Registry (`registry/signals.yaml`)

Raw fields W3 records, for the entries' `raw` lists (shapes in `derived/fingerprints.json`):

- `net.tls.clienthello`: add `keyShares` (`{group, length}[]`), `signatureAlgorithmsCert`,
  `pskKeyExchangeModes`, `compressCertificate`, `applicationSettings` (ALPS, both codepoints),
  `delegatedCredentials`, `recordSizeLimit` (nullable), `ech` (`{type, kdf, aead, configId,
  encLength, payloadLength}`, nullable), `compressionMethods`, `malformedExtensions`,
  `trailingData`. Derived names: `ja3`, `ja3n`, `ja4`, `peetprint` (existing).
- `net.tls.resumption`: `sessionIdLength`, `sessionTicketLength`, `pskIdentities`
  (`{length, obfuscatedTicketAge}[]`), `earlyData`, and the handshake outcome `resumed`.
- `net.http2.frames`: `frames` (`{type, flags, streamId, length}[]`), `settings`, `windowUpdates`,
  `priorities`, `headers` (`streamId`, `endStream`, `priority`, `fields`, `representations`,
  `pseudoHeaderOrder`, `complete`); blob `h2Preface`; derived `akamai` (`akamai-h2-v1`).
- `net.http.headers`: HTTP/1.x `method`, `target`, `proto`, `headers` (`{name, value}[]`, case
  kept), `lineEnding`; blob `h1Request`. JA4H stays disabled.
- `net.tcp.syn`: `ipVersion`, `ttl`, `df`, `ipId`, `tos`, `flowLabel`, `ipOptionsLength`,
  `window`, `windowScale`, `mss`, `optionKinds`, `timestampValue`, `timestampEcho`, `flags`, `seq`,
  `payloadLength`; blob `syn` (pcapng); derived `p0f` (`p0f-v1`). JA4T stays disabled.
- `net.rtt`: the `TCP_INFO` fields (`rttUs`, `rttVarUs`, `minRttUs`, `rcvRttUs`, `sndMss`, `rcvMss`,
  `advMss`, `pmtu`, `options`, `retransmits`, `totalRetrans`, `segsIn`, `segsOut`) and the TLS
  `handshakeUs`. JA4L stays disabled.
- Adapter back-references (plan §5.8): generate them from `netfp.Adapters()` (`id`, `algo`, `target`,
  `fidelity`, `specLicense`, `requires`, `enabled`) rather than writing them by hand.

## 6. Schemas and generated code

- Runtime validation embeds copies of `schemas/*.schema.json` in `server/internal/ingest/schemas/`;
  `TestEmbeddedSchemasMatchContract` fails when they drift and `go generate ./internal/ingest`
  refreshes them. Proposal: let `scripts/codegen.mjs` write them to
  `server/internal/contract/schemas/` with an `embed.FS`, so the copy lives with the generated code.

## 7. Root configuration

- `.gitignore` ignores `*.pcapng` outside `repro/fixtures/`. The lab fixtures of the reference test
  (`server/internal/netfp/testdata/lab/*.pcapng`, client packets of lab connections only) are
  force-added. Proposal: add `!server/**/testdata/**/*.pcapng`, or move them to
  `repro/fixtures/network/` in agreement with W6 and read them from there.
- Go dependencies are pinned to versions whose `go` directive is at most 1.25 (go-redis v9.22.0,
  x/net v0.50.0, x/sys v0.41.0, jsonschema v6.0.2, miniredis v2.41.0). Newer releases require Go
  1.26 and would raise `go.mod` and `go.work`; tracks should pin the same lines.

## 8. CI

- The AF_PACKET test (`TestCaptureLoopbackSYN`) skips without `CAP_NET_RAW`, as on the runner. To run
  it, add a step to the `go` job: `sudo env "PATH=$PATH" go test ./internal/syncap -run TestCaptureLoopbackSYN`.
- Fuzz smoke runs, one target per invocation, for example
  `go test ./internal/tlscap -run '^$' -fuzz FuzzReadClientHello -fuzztime 10s`, for the targets in
  `tlscap`, `h2cap`, `h1cap`, `syncap` and `netfp`.

## 9. Licences

- JA4 (TLS client) is BSD-3-Clause and implemented. JA4H, JA4T and JA4L (FoxIO License 1.1) are
  registered as disabled and not implemented; their inputs are stored.
- tls.peet.ws (TrackMe, GPL-3.0) is used as a hosted reference only; no code was copied.
- p0f v3 (LGPL) defines the signature format, which is reimplemented; the `p0f.fp` database is not
  bundled.
