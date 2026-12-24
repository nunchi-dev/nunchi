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
  | `OpenConn(ctx, store.Conn)`                             | register a connection you terminate yourself (QUIC: `Transport: "quic"`)                                    |
  | `AddCapture(ctx, connID, kind, mediaType, bytes, meta)` | store raw bytes of a connection; content goes to the content-addressed blob store                           |
  | `ObserveConn(ctx, connID, obs)`                         | structured per-connection record                                                                            |
  | `BindConn(ctx, connID, sid)`                            | link a connection to the session whose request it carried (sid cookie of an HTTP/3 request)                 |
  | `ObserveNonce(ctx, nonce, obs)`                         | record a probe hit that carried a page nonce (DNS label, TURN username); joins the session when it is known |
  | `ObserveSession(ctx, sid, obs)`                         | record a probe hit for a known session (CSS probe request with the sid cookie)                              |
  | `NonceSession(ctx, nonce)`                              | resolve a nonce to its session                                                                              |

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

| Package                   | Entry point                                                       | Input                                                     |
| ------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------- |
| `cmd/nunchi-server/front` | `(*Server).ServeConn(ctx, net.Conn, useTLS)`                      | a whole connection: the full capture and serving pipeline |
| `tlscap`                  | `ReadClientHello(io.Reader, max)`, `Peek(net.Conn, max)`          | client-to-server TCP stream                               |
| `tlscap`                  | `ParseClientHello(msg)`                                           | `network/tls-clienthello*.bin`                            |
| `h2cap`                   | `NewCapturer(max)` + `Write`, `Wrap(net.Conn, …)`, `ParsePreface` | decrypted client stream; `network/h2-preface*.bin`        |
| `h1cap`                   | `NewCapturer(max)` + `Write`, `Wrap(net.Conn, …)`, `ParseRequest` | client stream; `network/h1-request*.bin`                  |
| `syncap`                  | `ParseSYN(ipPacket)`, `IPPacket(linkType, frame)`, `ReadPCAPNG`   | packets; `network/syn.pcapng`                             |
| `netfp`                   | `ComputeAll(*Inputs)`, `Algorithms()`, `Adapters()`               | parsed captures                                           |
| `netfp/labtest`           | `ClientConnection(pcapng)`, `ParseKeyLog`, `DecryptClient`        | lab pcapng and TLS 1.3 key log (test support)             |
| `cmd/nunchi-server/front` | `Config.IPIntel` (`Lookup(netip.Addr) (ipintel.Result, error)`)   | recorded lookups from `network/ip-intel.jsonl`            |

A replayed connection gets its `net.ip.intel` lookup from `front.Config.IPIntel`. To rebuild a bundle
byte for byte, the harness should answer with the lookup recorded in `network/ip-intel.jsonl` rather
than consult live sources.

## 3. Collection API (W1, W7): additions to `docs/specs/collect-payload.md`

All bodies are JSON; errors are `{"error": code, "detail": text}`. Responses carry
`Cache-Control: no-store`. Cross-origin calls are allowed for configured origins only, with
credentials (`Access-Control-Allow-Credentials: true`).

| Endpoint              | Request                                                                                                                                       | Responses                                                                                                                                                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /session`       | no body; the `nunchi_sid` cookie when the page already has a session                                                                          | `200 {sid, nonce, nonceExpiresAt, registryVersion}` and `Set-Cookie: nunchi_sid=<token>; Path=/; HttpOnly; SameSite=Lax; Secure` (7 days); `429`                                                                               |
| `POST /plan`          | plan request (≤ 64 KiB, gzip allowed)                                                                                                         | `200` collection plan; rate-limited: `200` with `mode: none`, `reason: rate-limited`; `400 invalid-plan-request` or `env-digest-mismatch`; `403 unknown-nonce`; `409 nonce-reused`; `413`                                      |
| `POST /collect`       | collect payload; gzip with `Content-Encoding: gzip` or detected by its magic bytes (sendBeacon cannot set headers)                            | `200 {status: "stored", payloadId, segment, nonce}`; `200 {status: "duplicate", payloadId, nonce}`; `400 invalid-payload` / `invalid-blob`; `403 unknown-nonce`; `409 nonce-reused`; `413 too-large`; `429` with `Retry-After` |
| `PUT /blobs/{sha256}` | raw bytes of a blob sent with `encoding: upload` (≤ 16 MiB); the session cookie, or `Nunchi-Sid` with a `Nunchi-Nonce` issued to that session | `201 {status: "stored"}`; `200 {status: "exists"}`; `400 digest-mismatch`; `403 no-session`; `413`; `429`                                                                                                                      |
| `GET /conn`           | none                                                                                                                                          | `200` the decoded captures and fingerprints of the requesting connection (a lab view; the demo uses W7's `GET /v1/report`)                                                                                                     |

- **Session credentials** (decided by the main session, 2026-12-02; for `docs/specs/server-api.md`):
  - A session has a public id, `sid` (`s_…`), which payloads, bundles and reports carry, and a
    secret 256-bit token, which only the `nunchi_sid` cookie holds.
  - `POST /session` returns the public `sid` in its body, so the SDK is unchanged. The token never
    appears in a body, a log or a bundle: captures are stored with every cookie value,
    `Authorization` credentials, `Nunchi-Nonce`, and page nonces in the target, `Referer`,
    `Origin`, `Host` and `:authority` replaced character for character (h1cap/h2cap
    `DefaultPolicy`; meta `redacted`, `redactedOmitted`, `dropped`). This is the one exception to
    lossless capture. Every length and all other fingerprint material stay; JA4H's cookie-value
    section does not, so the server's `ja4h` is `ja4h-redacted-v1` (review round 1,
    contracts-api-1; round 2, contracts-api-r2-5 and server-tls-http-r2-2).
  - The store keeps only the SHA-256 of a token, so a copy of the store reveals no live credential.
    Looking a token up by its digest avoids comparing secrets.
  - The cookie is `HttpOnly; Path=/`. `Secure` is set on TLS, with `-secure-cookie`, and always
    with SameSite `None`. SameSite is `-cookie-samesite` (`lax` by default; `none` when the API is
    on another site than the page).
  - `/v1/*` find the session by the cookie token alone. `/collect` keeps the public `sid` and an
    issued nonce: the public id is no secret, and the nonce is the proof.
  - A repeated send of a stored payload changes nothing (its connection is not bound) and is
    answered with its follow-up nonce only when it carries the session's cookie. Otherwise anyone
    holding the bundle could resend a stored payload, receive the unused follow-up nonce and add
    evidence to the session.
  - Only an open nonce (issued, unexpired, unused) adds evidence: plans, probe observations and
    cookie-less uploads. Bundles name only closed nonces; observations of an open nonce wait
    outside the bundle until it closes.
  - `PUT /blobs` takes the cookie, which binds the connection, or `Nunchi-Sid` with an open
    `Nunchi-Nonce` of that session, or the nonce used by the payload that declares the blob with
    `encoding: upload`. A cookie-less upload binds no connection. The `Nunchi-Sid` header alone
    no longer authenticates.
  - Still to do: keep only uploaded blobs that an accepted payload of the session references, and
    collect the others after a short grace period. This comes with the retention sweep.
  - `collect-payload.md` changes "`sid` comes from the server-issued session cookie" to "`sid` is
    the public session id returned by `POST /session`".
- **I-JSON** (RFC 8785 builds on it):
  - `POST /collect` and `POST /plan` answer `400` when the body is not valid UTF-8 or holds an
    unpaired surrogate escape (`\ud800`). Go's decoder would silently turn either into U+FFFD,
    while JavaScript and Python keep a lone surrogate, so stored values and digests would differ.
  - The SDK keeps raw values lossless (ADR 0002). It sends a string for which `isWellFormed()` is
    false as the tagged object `{"$js": "string", "v": [UTF-16 code units]}`, decided by the main
    session for W1 (#44) and W9's decoder. `toWellFormed()` would replace the lone surrogate with
    U+FFFD and lose it.
  - Probe observations must be I-JSON as well (`store.Recorder` refuses others).
- **Follow-up nonce** (W1, contract PR #44):
  - Each stored payload's answer carries `nonce`, a fresh nonce issued to the session for the page's
    next payload.
  - A repeated send of the same `payloadId` gets the same value.
  - Replay mode issues none.
- **Nonces.** The server issues sessions and nonces, and a live plan or payload whose nonce was not
  issued to its `sid` is always rejected (`403`); a nonce issued to another session or used by
  another payload is a replay (`409`). There is no switch to turn this off: nonces appear in DNS
  names and probe URLs, so an unissued nonce could attach evidence to someone else's session. Plans
  do not consume the nonce, payloads do.
- **Blob references.** `blobs[].ref` must equal `blobs[].sha256` (contract PR #10); ingest answers
  `400 invalid-blob` otherwise, and stores the content under `client/blobs/<sha256>.<ext>`.
  - `<ext>` follows the media type: `png`, `f32` (`application/vnd.nunchi.f32le`, W2), `f64`
    (`application/vnd.nunchi.events-f64le`, W1), `rgba`, `wav`, `json`, `jsonl`, `txt`, `sdp`;
    otherwise `bin`.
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

| Path                                       | Content                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `network/connections.jsonl`                | one line per connection bound to the session, oldest first (`acceptedAt`, then `connId`): `{connId, transport, listener, local, remote, acceptedAt, sessions, files: {kind: path}, synPackets: [index], captures: [{kind, sha256, mediaType, bytes, at, meta}]}`                                                                                    |
| `network/tls-clienthello.bin`, `-2.bin`, … | distinct contents of one capture kind, numbered in order of first observation; identical contents share one file with `occurrences` (also `h2-preface`, `h1-request`, `quic-initial`)                                                                                                                                                               |
| `network/syn.pcapng`                       | every SYN of the session (retransmissions included), raw IP link type, microsecond timestamps                                                                                                                                                                                                                                                       |
| `network/<kind>.jsonl`                     | observations of that kind, oldest first: `tls` (handshake outcome: version, cipherSuite, alpn, serverName, resumed, echAccepted, handshakeUs), `rtt` (`TCP_INFO`), `ip-intel` (the `net.ip.intel` lookup made at accept time), `first-party` (the visitor ids the session recorded, `{firstPartyId}`), and W4's kinds (`dns`, `stun`, `css-probes`) |

- **`network/signals.jsonl`** (one `SignalResult` per signal, `ctx: "server"`, `ok: true`,
  `err: null`, `ms: 0`, `v` from the registry, in registry order). For per-connection signals
  (`net.ip.intel`, `net.tcp.syn`, `net.tls.clienthello`, `net.tls.resumption`, `net.http2.frames`,
  `net.http.headers`, `net.rtt`) `raw` holds the fields of the **primary connection** at the top
  level, as the registry declares them, plus `connId` and `connections`: the same fields for every
  connection that has the capture, in `network/connections.jsonl` order. The primary connection is
  the first in that order with the capture, so the rule needs nothing but the network files.
  `connId` and `connections` are bookkeeping, not registry fields; normalizers leave them out of
  every hash (agreed with W5 for review finding contracts-bundle-3).
  `storage.session-correlation` has `{connections: [{connId, transport, listener, local, remote,
  acceptedAt, sessions}], nonces}`.
  - `nonces` lists, sorted, the page nonces that the session's evidence uses: those of its payloads
    and of probe observations whose nonce a payload used, the server closed when its 10-minute
    probe window ended, or which expired unused.
  - Nonces issued but never used, such as the follow-up nonce of the last payload, are left out, so
    a replay rebuilds the same bytes.
  - W4's signals follow `docs/proposals/W4-contract.md` §2.
- **Text from the wire**:
  - Request lines and header fields can hold any bytes.
  - In the JSON views, every byte that is not part of valid UTF-8 becomes U+FFFD, as
    `encoding/json` does for struct fields. A malformed request therefore never stops a bundle.
  - The bytes themselves are kept in the capture files.
- **`net.http.headers` raw**: `{protocol ("HTTP/1.1" or "h2"), method, target, headers: [[name,
  value], ...] in wire order with names as received (HTTP/2 pseudo-headers included), lineEnding
  (HTTP/1.x only, else null), complete}`, the shape W9 asked for.
- **`derived/network.json`**: `{algorithms, derivedVersion: 1, values}`.
  - Keys are the registry `derived` names: `ja3`, `ja3n`, `ja4`, `peetprint`, `akamaiH2`, `p0f`,
    and `ja4Quic` (algo `ja4-v1`, `q` prefix, the main session's decision for `net.http3.quic`;
    W4 declares it in the registry).
  - `algorithms` lists every enabled adapter.
  - `values` holds an adapter's value from the first connection of the adapter's transport (in
    `network/connections.jsonl` order) whose captures give it one. That transport is QUIC for
    `ja4Quic` and TCP for the others. An adapter without a value is left out.
  - `ja4` is TLS over TCP only. The rule is `netfp.Adapter.Transport`, so W6's recompute applies
    the same code.
- Capture `meta`:
  - `tls-clienthello` has `{records: [{contentType?, version, length, count?}], recordsOmitted?}`,
    the record layout. Runs of equal records are counted, warning alerts are marked
    `contentType: 21`, and there are at most 64 entries. `recordVersion` comes from the first
    handshake record.
  - `tls-records` (the bytes read when tlscap could not read a ClientHello, at most 80 KiB) has
    `{error, bytes, truncated}`.
  - `h2-preface` and `h1-request` have `{status, redacted?, redactedOmitted?, dropped?}`
    (`complete`, `truncated`, `closed`). `redacted` lists at most 64 replaced values;
    `redactedOmitted` counts the others as `{values, length}`.
  - `syn` has `{linkType: "raw-ip", at}`.
- Merkle root: the files plus a metadata leaf (`manifest.json`, the SHA-256 of the canonical
  manifest without `merkleRoot` and `signature`). A signature therefore authenticates every
  manifest field.
- Manifest fields: `createdAt` is the session start (the first segment's `receivedAt` in replay
  mode), so rebuilds are byte-identical; `consentLevel`, `sdk` and `registryVersion` come from the
  latest segment (`T0` and the server's registry version for network-only bundles); `collectors`
  include the server-side signals present; `retainUntil` is set for every origin.
- `signature.keyId` is the first 16 hex characters of SHA-256 of the raw Ed25519 public key; keys are
  PKCS#8 PEM (`nunchi-server keygen`).
- Every assembled manifest is validated against `schemas/evidence-bundle.schema.json` before it is
  stored, and each accepted payload or uploaded blob rebuilds the session's bundle.

### Analysis hand-off and operator API (agreed with W5 on 2026-12-02)

The capture server (Go) and the analysis worker (Python, W5) meet on an admin listener, so Python
never runs in the request path. Proposed for `docs/specs/demo-api.md` (operator part) or a new
`docs/specs/admin-api.md`.

**Admin listener**

- `-admin-listen ADDR`, off by default.
- On a loopback address it answers only requests whose `Host` is `localhost` or a loopback
  address, and whose `Origin`, when present, is a loopback origin. A DNS-rebinding page is
  therefore refused. A bearer token is optional there, and a single sign-on proxy in front of it
  must send a loopback `Host`.
- On any other address the server refuses to start unless it has both:
  - TLS (`-admin-tls-cert`, `-admin-tls-key`);
  - client authentication: mutual TLS (`-admin-client-ca`) or a bearer token, compared in constant
    time. The token comes from `-admin-token-file` or the `NUNCHI_ADMIN_TOKEN` environment
    variable, never from the repository.
- The public listener never serves these routes, and a visitor's `nunchi_sid` cookie grants nothing
  on the admin listener.
- Errors are problem details (RFC 9457), as on the public API.

**Pending analysis** (W5 condition 1)

- A session's _analysis inputs_ are:
  - the files W5 reads: every `client/` file, `network/signals.jsonl` and `derived/network.json`;
  - the manifest `segments`.
- The inputs digest is the SHA-256 of the canonical JSON
  `{"files": [[path, sha256], ...] (sorted by path), "segments": [...]}`.
- A session is pending while it has a bundle but no stored analysis of its current inputs. The
  reseal after an upload changes neither, so it never marks the session pending again.

| Method and path                                                 | Answer                                                                                                                                                                                                                                          |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/analysis/pending?limit=&wait=`                   | `200 {"items": [{sid, manifest, inputs, sealedAt}]}`, oldest first. `limit` is 1 to 1000 (default 100). `wait` (0 to 30 s) long-polls while the list is empty.                                                                                  |
| `GET /admin/v1/bundles/{sid}`                                   | `200`: the deterministic tar export (as `nunchi-server bundle export -tar`), with headers `Nunchi-Manifest` (manifest digest) and `Nunchi-Analysis-Inputs`. `404` when the bundle is gone.                                                      |
| `PUT /admin/v1/bundles/{sid}/derived?basedOn=<manifest digest>` | `multipart/form-data`, one part per file, each named by its path (below). `200 {"manifest": <new digest>}`. `409` when `basedOn` is not the current manifest: export again and retry. `422` for an invalid document, `400` for an unknown part. |
| `GET /admin/v1/bundles?after=&limit=&wait=`                     | The bundle feed: `200 {"items": [{seq, sid, type, manifest, contributes, at}], "next": <cursor>}`.                                                                                                                                              |
| `PUT /admin/v1/stats`                                           | A report-stats document. `204`.                                                                                                                                                                                                                 |
| `GET /v1/stats`, `GET /v1/anomalies`                            | W7's operator endpoints (`docs/specs/demo-api.md`), served on the admin listener only.                                                                                                                                                          |

**Upload parts**

- Sealed into the bundle with role `derived-cache` and stored byte for byte (condition 2):
  - `derived/fingerprints.json` is required.
  - `derived/anomalies.json` is optional: suites from derive-v2 on write it.
  - The server answers `422` unless each document:
    - is canonical JSON followed by a line feed;
    - has `sessionId` equal to the bundle's session id;
    - has the same `suite` as the other document.
  - The manifest `algorithms` becomes the union of `derived/network.json`'s `algorithms`, each
    document's `algorithms`, and `{"suite": <suite>}`. A key that maps to two ids is `422`.
- Kept in W3's index only, never sealed (condition 3), because they depend on the dataset:
  - `index/uniqueness.json`: the visitor-report `uniqueness` object, or `null`;
  - `index/anomalies.json`: this session's report-stats `$defs/anomaly` items, with addresses already
    reduced and `kind`, `summary` and `browser` filled in.
- Only documents that the bundle alone can recompute are sealed. Per-visitor uniqueness, statistics
  and L5 links never are.
- When a session's inputs change (a new payload, blob or connection), the next seal drops both
  sealed documents and both index parts. The session is then pending again.

**Bundle feed** (condition 5)

- Each seal appends an item of `type: "sealed"` with the new `manifest`.
- A change of the research contribution appends `type: "contribution"`.
- The server now leaves out the seals and deletion of a session whose visitor never opted in
  (issue #76): the feed names a session from its opt-in on. `docs/specs/server-api.md`, _Bundle
  feed_, is the current contract; the items below are as proposed.
- Deletion (`DELETE /v1/report`, retention expiry) appends `type: "deleted"` with `manifest: null`.
  This is a tombstone.
- `contributes` is the session's opt-in at that moment.
- `seq` increases strictly, and `next` is an opaque cursor to pass as `after`. `wait` long-polls as
  above.
- Items are kept for the longest retention (30 days) plus a margin. An older `after` gets `410`;
  the worker then rebuilds its index from the start.

**Statistics** (condition 4)

- After each UTC day closes, the worker uploads the latest complete 30-day window for each
  `fingerprint.id`, at `minCount` 10.
- W3 validates each document against `schemas/report-stats.schema.json` (#43). It stores the
  document under (`window.from`, `window.to`, `fingerprint.id`, `minCount`).
- `GET /v1/stats` answers stored keys only:
  - without parameters, the newest window for `browserFP` at `minCount` 10;
  - any other `from`, `to` or `minCount` gets `400`. Windows computed on demand come later.

**Anomalies**

- `GET /v1/anomalies` filters (`os`, `kind`, `severity`), sorts (`observedAt` descending, then
  `sessionId`) and pages the stored `index/anomalies.json` items.
- Go needs no rule logic for this.

**Re-visit tests (`revisit-layers-v1`, W3)**

- When a test is created, the server saves, for 15 minutes, only parts of the first session's
  `derived/fingerprints.json`:
  - `layers.{browserFP, deviceFP, networkFP}`: `algo`, `missing` and `value`;
  - `signals.<id>.window`: `hash`, `norm` and `v`.
- Each layer is `same` or `different` when `algo` and `missing` match on both sides, else `unknown`.
- The outcome is:
  - `same-visitor` when browserFP is `same`;
  - otherwise `probable-link` when deviceFP is `same`;
  - otherwise `new-visitor`.
- Matched and differing signals compare L1 hashes of signals that have equal `norm` and `v`. They are
  ordered by the latest statistics' `entropyBits` for the visitor's OS, then by id.
- This waits on #43, which adds `algorithm` and `layers` and makes `score` and `thresholds` nullable.

**Implementation status** (`server/internal/ingest/admin.go`, `cmd/nunchi-server` flags):

- Done: the admin listener and its authentication, pending analysis with long polling, the export,
  the upload with every check above, the reseal, dropping stale analysis, the feed (`sealed`
  items), statistics and anomalies.
- Waiting for the demo API (`DELETE /v1/report`, `PUT /v1/report/contribution`) and the
  retention sweep: the `contribution` and `deleted` feed items. The sealed items already carry
  `contributes` from the session's opt-in.
- `/v1/anomalies` lists only sessions whose visitor opted in (`-anomalies-scope=contributed`, the
  default, decided by the main session). A deployment that asks for consent on its own site may
  choose `retained` (every session still kept).
- Full schema validation of uploaded statistics and anomaly items follows once
  `schemas/report-stats.schema.json` is on main (#43). Until then the keys, enums and dates are
  checked.
- W5's algorithm ids with dots (`norm-env.screen-v1`) need the relaxed `algorithms` pattern of #10
  in the embedded schema.

Specification: the main session decided on one `docs/specs/server-api.md`, with a section each for
the collection API, the demo API (`/v1/*`, moved from #43's `demo-api.md` once it is on main) and
this admin API. The session credentials of section 3 go into its security section.

Contract pull requests:

- nunchi-dev/nunchi#45 adds `docs/specs/server-api.md` and the `sid` sentence of
  `collect-payload.md`.
- nunchi-dev/nunchi#46, stacked on #10, extends `docs/specs/evidence-bundle.md`:
  - `network/connections.jsonl`, the observation files and the primary-connection rule;
  - `derived/adapters.json`;
  - the outputs outside bundles;
  - retention.
- Problem-detail errors with `code` now cover the collection API too (#11 `1a9498c`).

### Demo API (`/v1/*`): implementation of #43

`server/internal/ingest/demo.go` and `report.go` implement `docs/specs/demo-api.md` of #43, now
on main.

- #43's schemas are embedded with the others in `server/internal/ingest/schemas/`, and the tests
  read its examples from `schemas/examples/`. Every report the tests build validates against them.

**Sources of the report.** The report is built from the session's sealed bundle.

- `network`, from W3's records, `derived/network.json` and W4's probes:
  - `ip`: `connection` follows the lists (`tor`, `vpn`, `hosting` → datacenter), then `asnType`.
    `attribution` comes from `-ip-attribution`.
  - `tls`: counts without GREASE; `postQuantum` when a key share uses a hybrid group.
  - `tcp`: `initialTtl` is 64, 128 or 255. `osGuess` is `windows` for 128 and `unknown` for 64.
  - `dns`: the resolver address of W4's DNS probe. Its `asOrg`, `country` and `operator` (known
    public resolvers by ASN) come from the IP sources, and `ecsSubnet` from the ECS option.
  - `webrtc`: the client's `srflx` candidate, else W4's STUN-mapped address. `localCandidates` is
    `mdns` or `private-ip` from the host candidates.
- `browser`, from the client records, in the W9 §2 shapes that W1 and W2 write:
  - `environment`: the browser and OS from UA-CH brands and platform, else the User-Agent.
  - `fonts`: `fonts-detected-v1` on `probeSets.fpjs-52`.
  - `canvas`: the first variant's PNG; `noise` is W5's `render.canvas2d` `noiseVerdict`, else
    `unknown`.
  - `systemColors`: the light scheme.
  - A record that fails or is skipped gives `missing` with the reason in report vocabulary.
- `verdicts`: the `verdicts` object of W5's `derived/anomalies.json`.
- `uniqueness`: `index/uniqueness.json`.
- `adapters`, in report order:
  - client entries;
  - network entries from `derived/network.json`, in report order (`ja4-v1` first);
  - models, B before C.

  The client and model entries come from a new sealed upload part, `derived/adapters.json`:
  `{adapters, algorithms, derivedVersion, sessionId, suite}`, checked like the other documents.
- Layers stay `null` until produced. When new evidence retires an analysis, the report keeps
  showing it until the next one arrives, so a layer never returns to `null`.

**Values without a source yet.** These need curated reference tables, proposed as later work:

- `tls.family`, `http2.family` and `tcp.p0f` are `null`;
- `audio.cpuClass` is `unknown`.

**Behaviour**:

- Cross-origin and CSRF: CORS for exact allowlisted origins only, with `Vary: Origin`. `PUT`,
  `POST` and `DELETE` need an allowed `Origin` and `Content-Type: application/json`, else `403` or
  `415`.
- Every answer carries the four response headers of the spec. Errors are problem details with
  `code`.
- Rate limits: report polls at 120 a minute per session, other calls at 30, each answering `429`
  with `Retry-After`.
- `PUT /v1/report/contribution`:
  - sets the retention (30 days, or back to the visit's hour);
  - reseals the bundle with the new `retainUntil`;
  - appends a `contribution` feed item;
  - issues or removes the first-party cookie `nunchi_vid` (HttpOnly, up to the retention).
- `storage.persistence-audit`: a server record with `firstPartyId` when a request carries
  `nunchi_vid` (W9).
- `DELETE /v1/report` uses the retention sweep's deletion and clears both cookies. Deleting twice
  gives the same answer.
- Re-visit tests (`revisit-layers-v1`):
  - A test keeps the layers and signal prints of the session's analysis, plus SHA-256 digests of
    the session id, address, prefix and User-Agent. It keeps no raw values.
  - It lives 15 minutes, and never past `retainUntil`. A new test replaces the previous one.
  - `storageCleared` means the calling session differs from the saving one. `privateMode` is
    `null`.
  - Signals are ordered by the latest statistics' entropy for the visitor's OS, then by id.
  - `404` answers an unknown test, `410` an expired one, and `409` a session without a computed
    fingerprint.

### Retention and deletion (decided by the main session, 2026-12-02)

- **How long:** `-retention` defaults to one hour for visitor bundles, long enough for the report
  and a re-visit test, and to 30 days for lab and synthetic ones. `-retention-contributed` (30 days,
  at most the store's `RetainTTL`) applies once the visitor opts in. `retainUntil` is the session
  start plus the retention that applies, and opting in or out reseals the bundle with the new date.
- **Sweep** (`-sweep-every`, one minute):
  - Sessions are filed in hourly buckets by the end of their retention; the sweep deletes those due.
  - It deletes the session record and cookie tokens, segments and payload claims, nonces
    and their observations, the analysis, the pending entry, the bundle pointer and the index
    entry.
  - It deletes connections that no other session uses.
  - It deletes what the session collected, the state its plans are computed from.
  - A session without evidence goes too.
  - Each deletion appends a `deleted` tombstone to the bundle feed (of a session that the feed
    names: see _Bundle feed_ above).
  - `DELETE /v1/report` will use the same deletion.
- **Blob collection** (`-collect-every`, ten minutes):
  - Marked: the manifests of the live bundles, every file they list, and those sessions' analysis
    documents and index parts.
  - Deleted: every other blob last stored more than `-blob-grace` (one hour) ago. Uploads that no
    accepted payload references go this way.
  - Storing existing content again refreshes its time, so a blob that a new bundle reuses is not
    collected while that bundle is being sealed.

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
- `net.rtt`: `tcpInfo` (samples: `source`, `state`, `rttUs`, `rttVarUs`, `minRttUs`, `rcvRttUs`,
  `sndMss`, `rcvMss`, `advMss`, `pmtu`, `options`, `retransmits`, `totalRetrans`, `segsIn`,
  `segsOut`, `reordering`, and from version 2 `unavailable`: the members that macOS's
  `TCP_CONNECTION_INFO` or Windows's `SIO_TCP_INFO` lacks, which read 0). macOS's times are whole
  milliseconds, so its `rttUs` and `rttVarUs` of 0 mean under 1 ms. `handshakeUs`.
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
- `storage.persistence-audit` (server side): `{firstPartyId, otherFirstPartyIds?}`, built from the
  visitor ids that the session recorded (`network/first-party.jsonl`). The ids come from the
  opt-in visitor cookie `nunchi_vid` (decided by the main session, 2026-12-03).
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
- Go 1.26 (#13, merged) lifted the dependency pins. The branch merged main and moved to current
  releases:
  - go-redis v9.24.1, jsonschema/v6 v6.0.3;
  - x/net v0.63.0, x/sys v0.50.0, x/text v0.44.0;
  - maxminddb-golang v2.9.1.

## 8. CI

- The AF_PACKET test (`TestCaptureLoopbackSYN`) skips without `CAP_NET_RAW`, as on the runner. To run
  it, add a step to the `go` job: `sudo env "PATH=$PATH" go test ./internal/syncap -run TestCaptureLoopbackSYN`.
- Fuzz smoke runs, one target per invocation, for example
  `go test ./internal/tlscap -run '^$' -fuzz FuzzReadClientHello -fuzztime 10s`, for the targets in
  `tlscap`, `h2cap`, `h1cap`, `syncap`, `netfp`, `canonjson` and `ingest/ipintel`.

## 9. Licences

- JA4 (TLS client) is BSD-3-Clause and implemented. JA4H, JA4T and JA4L (FoxIO License 1.1) are
  registered as disabled and not implemented; their inputs are stored, apart from cookie values,
  so the server's JA4H is the variant `ja4h-redacted-v1` (grade B).
- tls.peet.ws (TrackMe, GPL-3.0) is used as a hosted reference only; no code was copied.
- p0f v3 (LGPL) defines the signature format, which is reimplemented; the `p0f.fp` database is not
  bundled.
- `github.com/oschwald/maxminddb-golang/v2` v2.9.1 (ISC) reads MMDB files.
- IP intelligence data is never bundled. Licences and attribution duties of the recommended sources
  are listed in `server/internal/ingest/ipintel/README.md`.
