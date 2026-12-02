# W3 contract proposal: server capture

- Track: W3 (server capture), umbrella pull request from `track/w3-server-capture`
- Status: proposal, revised after contract PRs #10, #13 and #32
- Contracts (`registry/`, `schemas/`, `docs/specs/`, generated code, `.github/`, root
  configuration) belong to the integration owner. This file lists the interfaces other tracks can
  build on today and the exact contract changes W3 asks for. Sections 3 to 8 are change requests.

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
| `cmd/nunchi-server/front`   | `Config.IPIntel` (`Lookup(netip.Addr) (ipintel.Result, error)`)     | recorded lookups from `network/ip-intel.jsonl`            |

A replayed connection gets its `net.ip.intel` lookup from `front.Config.IPIntel`. To rebuild a bundle
byte for byte, the harness should answer with the lookup recorded in `network/ip-intel.jsonl` rather
than consult live sources.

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
| `GET /conn`             | none                                                                                                        | `200` the decoded captures and fingerprints of the requesting connection (a lab view; the demo uses W7's `GET /v1/report`)                                                        |

- **Nonces.** The server issues sessions and nonces, and a live plan or payload whose nonce was not
  issued to its `sid` is always rejected (`403`); a nonce issued to another session or used by
  another payload is a replay (`409`). There is no switch to turn this off: nonces appear in DNS
  names and probe URLs, so an unissued nonce could attach evidence to someone else's session. Plans
  do not consume the nonce, payloads do.
- **Blob references.** `blobs[].ref` must equal `blobs[].sha256` (contract PR #10); ingest answers
  `400 invalid-blob` otherwise, and stores the content under `client/blobs/<sha256>.<ext>`.
- **Replay mode** (contract PR #32): `nunchi-server -replay` refuses to start unless every listener is a
  loopback address. In replay mode a request with `X-Nunchi-Replay: 1` from a loopback client is
  accepted with its stored `sid` and `nonce`, and `X-Nunchi-Received-At` (RFC 3339) becomes the
  segment's `receivedAt` and, for a new session, the bundle's `createdAt`. Without replay mode the
  header is answered with `403 replay-disabled`; live requests keep the nonce rule above.
- `envDigest` is recomputed from `env` (canonical JSON); a mismatch is `400`, so SDK
  canonicalisation bugs surface immediately.
- Per-session limits are those of `docs/specs/dedup.md`; per-prefix limits (IPv4 /24, IPv6 /48)
  default to 600 sessions, 1,200 plans and 2,400 payloads per minute.
- Size limits answer `413` before schema validation, so `maxItems` violations of `PAYLOAD_LIMITS` are
  `413`, not `400`. Uncompressed bodies may use the full 16 MiB; compressed bodies at most 4 MiB.

## 4. Evidence bundle (W5, W6): what W3 writes

The writer follows contract PRs #10 and #32: every JSON document and JSON Lines record is canonical
JSON (`server/internal/canonjson`, checked against `schemas/examples/canonical-json.vectors.json`),
`client/payloads/<payloadId>.json` replaces the `client/segments.jsonl` proposed earlier, and
`derived/` has one writer per file. Remaining additions to `docs/specs/evidence-bundle.md`:

| Path                                       | Content                                                                                                                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `network/connections.jsonl`                | one line per connection bound to the session, oldest first (`acceptedAt`, then `connId`): `{connId, transport, listener, local, remote, acceptedAt, sessions, files: {kind: path}, synPackets: [index], captures: [{kind, sha256, mediaType, bytes, at, meta}]}` |
| `network/tls-clienthello.bin`, `-2.bin`, … | distinct contents of one capture kind, numbered in order of first observation; identical contents share one file with `occurrences` (also `h2-preface`, `h1-request`, `quic-initial`)                                    |
| `network/syn.pcapng`                       | every SYN of the session (retransmissions included), raw IP link type, microsecond timestamps                                                                                                                            |
| `network/<kind>.jsonl`                     | observations of that kind, oldest first: `tls` (handshake outcome: version, cipherSuite, alpn, serverName, resumed, echAccepted, handshakeUs), `rtt` (`TCP_INFO`), `ip-intel` (the `net.ip.intel` lookup made at accept time), and W4's kinds |

- **`network/signals.jsonl`** (one `SignalResult` per signal, `ctx: "server"`, `ok: true`,
  `err: null`, `ms: 0`, `v` from the registry, in registry order). For per-connection signals
  (`net.ip.intel`, `net.tcp.syn`, `net.tls.clienthello`, `net.tls.resumption`, `net.http2.frames`,
  `net.http.headers`, `net.rtt`) `raw` holds the fields of the **primary connection** at the top
  level, as the registry declares them, plus `connId` and `connections`: the same fields for every
  connection that has the capture, in `network/connections.jsonl` order. The primary connection is
  the first in that order with the capture, so the rule needs nothing but the network files.
  `storage.session-correlation` has `{connections: [{connId, transport, listener, local, remote,
  acceptedAt, sessions}], nonces}`. W4's signals follow `docs/proposals/W4-contract.md` §2.
- **`net.http.headers` raw**: `{protocol ("HTTP/1.1" or "h2"), method, target, headers: [[name,
  value], ...] in wire order with names as received (HTTP/2 pseudo-headers included), lineEnding
  (HTTP/1.x only, else null), complete}`, the shape W9 asked for.
- **`derived/network.json`**: `{algorithms, derivedVersion: 1, values}` keyed by the registry
  `derived` names (`ja3`, `ja3n`, `ja4`, `peetprint`, `akamaiH2`, `p0f`). `algorithms` lists every
  enabled adapter; `values` holds an adapter's value from the first TCP connection (in
  `network/connections.jsonl` order) whose captures give it one, and leaves it out otherwise. This
  is the rule W6's recompute must apply. JA4 over QUIC (`q` prefix) needs its own registry
  `derived` name under `net.http3.quic`.
- Capture `meta`: `tls-clienthello` has `{records: [{version, length}]}` (the record layout, from
  which `recordVersion` comes); `h2-preface` and `h1-request` have `{status}` (`complete`,
  `truncated`, `closed`); `syn` has `{linkType: "raw-ip", at}`.
- Manifest fields: `createdAt` is the session start (the first segment's `receivedAt` in replay
  mode), so rebuilds are byte-identical; `consentLevel`, `sdk` and `registryVersion` come from the
  latest segment (`T0` and the server's registry version for network-only bundles); `collectors`
  include the server-side signals present; `retainUntil` is set for every origin.
- `signature.keyId` is the first 16 hex characters of SHA-256 of the raw Ed25519 public key; keys are
  PKCS#8 PEM (`nunchi-server keygen`).
- Every assembled manifest is validated against `schemas/evidence-bundle.schema.json` before it is
  stored, and each accepted payload or uploaded blob rebuilds the session's bundle.

### Analysis documents (`derived/fingerprints.json`, `derived/anomalies.json`)

Proposed hand-off between the capture server (Go) and the analysis pipeline (Python), which keeps
ingest fast and never runs Python in the request path:

1. Each rebuild seals the bundle with the server's files only and marks the session as pending
   analysis.
2. An analysis worker (W5) polls an admin API on a separate listener (`-admin-listen`, loopback by
   default, off unless set): `GET /admin/v1/analysis/pending` lists `{sid, manifest}` (manifest
   digest), and `GET /admin/v1/bundles/{sid}` returns the deterministic tar export.
3. The worker runs its recorded suite and uploads the two documents with the manifest digest it
   worked from: `PUT /admin/v1/bundles/{sid}/derived?basedOn=<digest>` (multipart, one part per
   file).
4. The server answers `409` when the bundle changed in the meantime (the worker retries with the new
   export); otherwise it stores the documents, sets `manifest.algorithms` to the union of every
   derived document's `algorithms` plus the analysis `suite`, and reseals.
5. A later payload rebuilds the bundle without the stale analysis documents and marks the session
   pending again.

The same admin listener can serve W7's operator endpoints (`/v1/stats`, `/v1/anomalies`) from the
files W5 publishes.

## 5. Registry (`registry/signals.yaml`)

W3 updates its own entries in its implementation PR once contract PR #10 (registry 0.3.0) is on
`main`, following PR #8: `status: implemented` for `net.tcp.syn`, `net.tls.clienthello`,
`net.tls.resumption`, `net.http2.frames`, `net.http.headers`, `net.rtt` and
`storage.session-correlation`, `raw:` lists matching section 4, and `version` kept at 1 because no
earlier raw shape was ever produced. Fields per entry (per connection; see section 4 for the
`connections` and `connId` wrapping):

- `net.tls.clienthello`: the current list plus `records`, `keyShares` (`{group, length}[]`),
  `signatureAlgorithmsCert`, `pskKeyExchangeModes`, `compressCertificate`, `applicationSettings`
  (ALPS, both codepoints), `delegatedCredentials`, `recordSizeLimit` (nullable), `ech` (nullable),
  `compressionMethods`, `sessionIdLength`, `sessionTicketLength`, `pskIdentities`, `earlyData`,
  `malformedExtensions`, `trailingData`.
- `net.tls.resumption`: `sessionIdLength`, `sessionTicketLength`, `pskIdentities`, `earlyData`,
  and the handshake outcome `resumed`, `tlsVersion`, `cipherSuite`, `alpn` (null when the handshake
  failed).
- `net.http2.frames`: `frames`, `settings`, `windowUpdates`, `priorities`, `headers` (`streamId`,
  `endStream`, `priority`, `fields`, `representations`, `pseudoHeaderOrder`, `complete`),
  `trailingBytes`, `errors`.
- `net.http.headers`: as in section 4.
- `net.tcp.syn`: `ipVersion`, `ttl`, `df`, `ipId`, `tos`, `flowLabel`, `ipOptionsLength`, `window`,
  `windowScale`, `mss`, `optionKinds`, `timestampValue`, `timestampEcho`, `flags`, `seq`,
  `payloadLength`, `synCount`.
- `net.rtt`: `tcpInfo` (samples: `rttUs`, `rttVarUs`, `minRttUs`, `rcvRttUs`, `sndMss`, `rcvMss`,
  `advMss`, `pmtu`, `options`, `retransmits`, `totalRetrans`, `segsIn`, `segsOut`), `handshakeUs`.
- `net.ip.intel`:
  - Address fields: `ip` (no zone, IPv4-mapped addresses unmapped), `ipVersion`, `prefix` (/24 or /48).
  - ASN source: `asn`, `asOrg`, `asNetwork`.
  - ASN lists: `asnType` (free-form lowercase word; the catalog types are `residential`, `mobile`,
    `hosting`, `education`, `business`, `government`).
  - Geo source: `country`, `city`, `latitude`, `longitude`, `accuracyRadiusKm`.
  - Address lists: `tor`, `vpn`, `proxy`, `hosting` (true/false; null when no list is configured).
  - `sources`: `[{field, value, name, format, sha256, bytes, entries, databaseType, updatedAt}]`.
  - Every source field is nullable. These are the fields W5 (`asOrg`, `asnType`, `tor`, `vpn`,
    `proxy`) and W9 (`ip`) asked for, plus the catalog's geolocation fields.
  - Sources are files the operator configures at runtime (`-ip-asn`, `-ip-geo`, `-ip-asn-type`,
    `-ip-list`) and never commits. `server/internal/ingest/ipintel/README.md` lists sources with
    usable licences (IPtoASN PDDL, DB-IP Lite CC BY 4.0, IPinfo Lite CC BY-SA 4.0, Tor Metrics CC0,
    lord-alfred/ipranges CC0, bad-asn-list MIT) and those to avoid (GeoLite2 EULA, PeeringDB AUP,
    unlicensed lists).
  - rDNS (catalog) is not collected: it is an active lookup per connection. Proposed as a later,
    optional source.
- `storage.persistence-audit` (server side): W9's `firstPartyId` needs a long-lived first-party
  visitor cookie, which nunchi-server does not set today; open question for the integration owner.
- Adapter back-references (plan §5.8): generate them from `netfp.Adapters()` (`id`, `algo`, `target`,
  `fidelity`, `specLicense`, `requires`, `enabled`) rather than writing them by hand.

## 6. Schemas and generated code

- Runtime validation embeds copies of `schemas/*.schema.json` in `server/internal/ingest/schemas/`;
  `TestEmbeddedSchemasMatchContract` fails when they drift and `go generate ./internal/ingest`
  refreshes them. Proposal: let `scripts/codegen.mjs` write them to
  `server/internal/contract/schemas/` with an `embed.FS`, so the copy lives with the generated code.
- `server/internal/canonjson` (in the interfaces PR #42) is the shared canonical-JSON package for
  ingest, the bundle writer and W6's replay harness.

## 7. Root configuration

- `.gitignore` ignores `*.pcapng` outside `repro/fixtures/`. The lab fixtures of the reference test
  (`server/internal/netfp/testdata/lab/*.pcapng`, client packets of lab connections only) are
  force-added. Proposal: add `!server/**/testdata/**/*.pcapng`, or move them to
  `repro/fixtures/network/` in agreement with W6 and read them from there.
- Go 1.26 (contract PR #13) lifts the dependency pins: after rebasing, W3 updates go-redis, x/net,
  x/sys and jsonschema with `go get` and `go mod tidy`.

## 8. CI

- The AF_PACKET test (`TestCaptureLoopbackSYN`) skips without `CAP_NET_RAW`, as on the runner. To run
  it, add a step to the `go` job: `sudo env "PATH=$PATH" go test ./internal/syncap -run TestCaptureLoopbackSYN`.
- Fuzz smoke runs, one target per invocation, for example
  `go test ./internal/tlscap -run '^$' -fuzz FuzzReadClientHello -fuzztime 10s`, for the targets in
  `tlscap`, `h2cap`, `h1cap`, `syncap`, `netfp`, `canonjson` and `ingest/ipintel`.

## 9. Licences

- JA4 (TLS client) is BSD-3-Clause and implemented. JA4H, JA4T and JA4L (FoxIO License 1.1) are
  registered as disabled and not implemented; their inputs are stored.
- tls.peet.ws (TrackMe, GPL-3.0) is used as a hosted reference only; no code was copied.
- p0f v3 (LGPL) defines the signature format, which is reimplemented; the `p0f.fp` database is not
  bundled.
- `github.com/oschwald/maxminddb-golang` v1.13.1 (ISC) reads MMDB files. Move to v2 once Go 1.26 is
  the minimum (#13).
- IP intelligence data is never bundled. Licences and attribution duties of the recommended sources
  are listed in `server/internal/ingest/ipintel/README.md`.
