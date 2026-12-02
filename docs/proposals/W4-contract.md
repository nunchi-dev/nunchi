# W4 contract proposal: server probes

Track W4 (STUN/TURN, authoritative DNS, CSS-only and QUIC probes) needs the contract changes below.
None of them is applied by the W4 pull requests; the main session owns `registry/`, `schemas/`,
`docs/specs/`, generated code, `.github/` and the root configuration.

| #   | File                                  | Change                                                                     | Affects    |
| --- | ------------------------------------- | -------------------------------------------------------------------------- | ---------- |
| 1   | `go.work`                             | `go 1.25` → `go 1.25.0`                                                    | W3, W4, W6 |
| 2   | `.github/workflows/ci.yml`            | Pin the Go job to the latest 1.25 patch                                    | all Go     |
| 3   | `docs/specs/evidence-bundle.md`       | Add `network/css-probes.jsonl`, `network/quic.jsonl`; define network lines | W3, W5, W6 |
| 4   | `docs/specs/probes.md` (new)          | Probe token, probe names and URLs, TURN credentials, sink                  | W1, W2, W3 |
| 5   | `schemas/collection-plan.schema.json` | Optional `probes` object (token, ICE servers, probe URLs)                  | W1, W2, W3 |
| 6   | `registry/signals.yaml`               | Raw fields, params and derived values for N5, N8, C6, M6                   | W2, W5     |
| 7   | Track scope (plan §9.1)               | Add `server/internal/probe` and `server/cmd/nunchi-probes` to W4           | W3         |
| 8   | `.gitattributes`                      | `packages/css-probes/generated/** linguist-generated=true`                 | —          |

## 1. `go.work`: `go 1.25.0`

quic-go v0.61.0 (the last release that supports Go 1.25), miekg/dns v1.1.73 and current
`golang.org/x/{net,crypto,sys}` declare `go 1.25.0`, so `go mod tidy` writes `go 1.25.0` into
`server/go.mod`. With `go.work` still at `go 1.25`, every `go` command in the workspace fails:

```text
go: module . listed in go.work file requires go >= 1.25.0, but go.work lists go 1.25
```

```diff
-go 1.25
+go 1.25.0

 use ./server
```

W3 hits the same error as soon as it adds `golang.org/x/net` (HTTP/2 framer). Staying on `go 1.25`
would mean quic-go v0.59.1 and miekg/dns v1.1.72, which select `golang.org/x/net` v0.48 and
`golang.org/x/crypto` v0.48 with many open advisories (OSV), so W4 does not do that.

## 2. CI: Go version

`actions/setup-go` with `go-version-file: server/go.mod` installs exactly the version in the `go`
line. After item 1 that is Go 1.25.0, not the latest 1.25 patch. Suggested change to the `go` job:

```diff
       - uses: actions/setup-go@v5
         with:
-          go-version-file: server/go.mod
+          go-version: '1.25.x'
           cache: false
```

Optional, later: a `workflow_dispatch` job that runs the probe lab
(`docker compose -f deploy/probes/compose.yaml run --rm browser-eim` and `browser-sym`) on
`ubuntu-latest`. It needs Docker and builds a Chromium image (a few minutes), so it does not belong
in the required `ci-ok` path.

## 3. Evidence bundle: network files of the probes

Layout changes in `docs/specs/evidence-bundle.md`:

```diff
   network/h1-request.bin        raw HTTP/1.1 request head
-  network/quic-initial.bin      QUIC Initial (decrypted CRYPTO frames and transport parameters)
+  network/quic.jsonl            QUIC first flights: datagrams as received, ClientHello, transport parameters
   network/dns.jsonl             resolver probe observations
   network/stun.jsonl            STUN/TURN transactions
+  network/css-probes.jsonl      CSS-only probe loads (stylesheet and bit loads)
   network/rtt.jsonl             round-trip samples
```

`quic-initial.bin` cannot hold several connections and loses the packet layout. A JSON line per
connection keeps the protected datagrams (base64, the raw evidence: Initial keys derive from the
Destination Connection ID, so the capture can be recomputed and replayed), the reassembled
ClientHello and the transport parameters in wire order.

Proposed new section "Network files" (one JSON object per line, field order as written; `at` is UTC
RFC 3339 with nanoseconds; `instance` labels the probe process that recorded the line). The
current implementation is the reference: Go types in `server/internal/{stun,dnsauth,cssprobe,quiccap}`.

| File               | `kind`       | Fields                                                                                                                                                                                                                                                                                                                                                           |
| ------------------ | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stun.jsonl`       | `stun`       | `transport`, `server` (probe address), `client` (source address = mapped address), `method`, `methodCode`, `class`, `transactionId` (hex), `attributes` (types in wire order), `username`, `software`, `raw` (message, base64), `attribution` (`credential`, `source-address`, `none`)                                                                           |
| `stun.jsonl`       | `turn-auth`  | `transport`, `server`, `client`, `method`, `username`, `realm`, `verdict`                                                                                                                                                                                                                                                                                        |
| `dns.jsonl`        | `query`      | `transport`, `resolver` (source address), `server`, `id`, `opcode`, `flags` {`rd`,`cd`,`ad`,`z`}, `qname` (as received, letter case kept), `qtype`, `qclass`, `edns` {`version`,`udpSize`,`do`,`flagBits`,`options`[{`code`,`data` (hex),`ecs`}]} or null, `rcode` (answered), `raw` (base64)                                                                    |
| `dns.jsonl`        | `fetch`      | `host` (as received), `client`, `method`, `path`, `proto`, `tls`, `userAgent`                                                                                                                                                                                                                                                                                    |
| `css-probes.jsonl` | `stylesheet` | `catalog`, `version`, `path`, `client`, `proto`, `headers` (accept, accept-encoding, accept-language, purpose, sec-fetch-dest/mode/site, sec-purpose, user-agent, via)                                                                                                                                                                                           |
| `css-probes.jsonl` | `hit`        | as `stylesheet`, plus `bit`                                                                                                                                                                                                                                                                                                                                      |
| `quic.jsonl`       | `initial`    | `client`, `server`, `version`, `dcid`, `datagrams` (base64, as received), `datagramSizes`, `packets` [{`datagram`,`type`,`length`,`pn`,`pnLength`,`dcid`,`scid`,`tokenLength`,`frames`}], `clientHello` (base64), `complete`, `tlsExtensions`, `alpn`, `sni`, `transportParametersExtension`, `transportParameters` [{`id`,`value` (hex),`name`,`int`,`grease`}] |

Derived values for `derived/fingerprints.json` (pure functions of the files above):

| Output         | Algorithm           | Implementation                                                         |
| -------------- | ------------------- | ---------------------------------------------------------------------- |
| NAT mapping    | `nat-mapping-v1`    | `stun.ClassifyMapping(stun.MappingsFromRecords(stun.jsonl))`           |
| CSS probe bits | `css-probe-bits-v1` | `cssprobe.Decode(catalog, cssprobe.HitsFromRecords(...))`, TS `decode` |
| QUIC JA4 (`q`) | `ja4-v1`            | W3's ClientHello parser (`tlscap`) over `clientHello`                  |

## 4. New spec `docs/specs/probes.md`

Proposed content (implemented in `server/internal/probe` and `server/internal/stun`):

- **Probe token**: `base32(id ‖ tag)`, lowercase RFC 4648 alphabet without padding, 24 characters,
  where `id = HMAC-SHA256(key, "nunchi/probe-token/v1/id\0" ‖ sid)[:10]` and
  `tag = HMAC-SHA256(key, "nunchi/probe-token/v1/tag\0" ‖ id)[:5]`. Deterministic per session; the
  session id cannot be recovered from it, so it can appear in resolver logs and TURN usernames.
  The tag lets every probe reject tokens it did not issue without knowing the session. Keys are at
  least 32 bytes; a keyring issues with its first key and accepts all (rotation). Test vector: key
  32×`0x01`, sid `0190f3a2-7c41-7c3e-9a51-3f0c2b8e4d17` → `hqqrfwcjrhnjiv3ozodkszzs`.
- **Session key of probe observations** is the probe token. The bundle writer, which knows the
  session id, computes `Token(sid)`; probe processes need no shared state.
- **Resolver probe**: `http(s)://[<label>.]<token>.r.<zone>/p.gif`, `<label>` a per-load cache
  buster. The authoritative server answers `r.<zone>` (an empty non-terminal) with NODATA so that
  resolvers minimising query names reach the full name, and echoes ECS with scope 0.
- **CSS probe**: stylesheet `<prefix><token>/<version>/s.css`, loads `<prefix><token>/<version>/h/<bit>`
  (prefix `/cp/`), answered `204 No Content`, `Cache-Control: no-store`.
- **TURN credentials** (TURN REST API, compatible with coturn `use-auth-secret`):
  `username = "<expiry unix seconds>:<token>"`, `credential = base64(HMAC-SHA1(secret, username))`,
  realm `nunchi`, lifetime 10 minutes. Authenticated Allocates are recorded and refused with 486;
  the probe never relays.
- **ICE servers** for a session (`stun.ICEServers`): one entry with `stun:` URLs for every probe
  address and one with `turn:<addr>?transport=udp` URLs and the credentials, so every address
  records the session's mapped address:

```json
[
  {
    "urls": [
      "stun:stun-a.probe.example:3478",
      "stun:stun-a.probe.example:3479",
      "stun:stun-b.probe.example:3478"
    ]
  },
  {
    "urls": [
      "turn:stun-a.probe.example:3478?transport=udp",
      "turn:stun-a.probe.example:3479?transport=udp",
      "turn:stun-b.probe.example:3478?transport=udp"
    ],
    "username": "1767225600:hqqrfwcjrhnjiv3ozodkszzs",
    "credential": "BZvjpNyfIYyk6JBKtFdaljaQjzk="
  }
]
```

- **NAT mapping** needs two probe IPs; an alternate port on the first distinguishes address-dependent
  from address-and-port-dependent mapping. Requests without credentials (plain Binding) are
  attributed to the session that authenticated from the same source at the same probe address
  within 15 s, otherwise recorded unattributed.

## 5. Collection plan: `probes`

The SDK needs the session's token, ICE servers and resolver-probe URL. Proposed optional property
of `schemas/collection-plan.schema.json` (present when the plan collects `media.ice` or
`net.dns.resolver`), with the matching TypeScript, Go and Python types and an example:

```json
"probes": {
  "type": "object",
  "additionalProperties": false,
  "required": ["token"],
  "description": "Session-scoped probe parameters (docs/specs/probes.md).",
  "properties": {
    "token": { "type": "string", "pattern": "^[a-z2-7]{24}$" },
    "iceServers": {
      "type": "array",
      "maxItems": 8,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["urls"],
        "properties": {
          "urls": {
            "type": "array",
            "minItems": 1,
            "maxItems": 8,
            "items": { "type": "string", "pattern": "^(stun|turn|turns):" }
          },
          "username": { "type": "string", "maxLength": 128 },
          "credential": { "type": "string", "maxLength": 128 }
        }
      }
    },
    "resolverProbeUrl": { "type": "string", "format": "uri", "maxLength": 512 },
    "cssProbeStylesheetUrl": { "type": "string", "maxLength": 512 }
  }
}
```

W2 passes `iceServers` unchanged to `RTCPeerConnection`, records `icecandidateerror` events
(486 from TURN is expected) and loads `resolverProbeUrl` (Resource Timing works:
`Timing-Allow-Origin: *`). The SDK never derives tokens or credentials itself.

## 6. Registry entries

Proposed additions (status stays `planned` until W3 wires the probes into `nunchi-server`; then
`implemented`). Raw fields describe the network lines of item 3.

```yaml
- id: net.http3.quic # N5
  params: { quicVersions: ["0x00000001", "0x6b3343cf"], firstFlightDatagrams: 8 }
  raw:
    - {
        name: datagrams,
        type: "string[]",
        description: "UDP payloads of the client's first flight, base64, protected as received",
      }
    - { name: version, type: integer, description: QUIC version of the first Initial }
    - {
        name: dcid,
        type: string,
        description: "Destination Connection ID of the first Initial, hex (Initial keys derive from it)",
      }
    - {
        name: packets,
        type: "object[]",
        description: "Per long-header packet: type, length, pn, pnLength, dcid, scid, tokenLength, frames",
      }
    - {
        name: clientHello,
        type: string,
        description: "Reassembled ClientHello handshake message, base64",
      }
    - {
        name: transportParameters,
        type: "object[]",
        description: "id, value (hex) in wire order, GREASE included",
      }
    - { name: tlsExtensions, type: "integer[]", description: Extension types in wire order }
    - { name: alpn, type: "string[]" }
  derived:
    - { name: ja4, algo: ja4-v1, description: JA4 with the q prefix over clientHello }
  notes: Raw lines in network/quic.jsonl. HTTP/3 SETTINGS are not captured yet (quic-go exposes no raw frame).

- id: net.dns.resolver # N8
  params: { probeLabel: r, answerTtlSeconds: 60 }
  raw:
    - { name: resolver, type: string, description: Source address of the query }
    - { name: transport, type: string, description: udp or tcp }
    - { name: qname, type: string, description: Query name as received (0x20 case pattern) }
    - { name: qtype, type: integer }
    - { name: flags, type: object, description: "rd, cd, ad, z" }
    - {
        name: edns,
        type: object,
        nullable: true,
        description: "version, udpSize, do, flagBits, options (code, data hex, ecs)",
      }
    - { name: raw, type: string, description: Query message, base64 }
    - {
        name: fetchClient,
        type: string,
        nullable: true,
        description: Client address of the HTTP fetch that followed,
      }
  notes: Raw lines in network/dns.jsonl (kinds query and fetch). DNSSEC validation probing is a follow-up.

- id: css.nojs-probes # C6
  params: { catalog: nunchi-css, catalogVersion: 1, bits: 205 }
  raw:
    - {
        name: loads,
        type: "object[]",
        description: "Per request: kind (stylesheet or hit), bit, path, client, proto, headers",
      }
  derived:
    - {
        name: bits,
        algo: css-probe-bits-v1,
        description: "Bit string, controls, canary hits, preload verdict, condition values",
      }
  defenses: [css-unconditional-preload]
  notes: >-
    Raw lines in network/css-probes.jsonl. Catalog: packages/css-probes (generated/nunchi-css.v1.json).
    Canary bits expose unconditional preloading (all bits 1), which is recorded as a signal.

- id: media.ice # M6, server side
  params:
    { realm: nunchi, credentialLifetimeSeconds: 600, attributionWindowSeconds: 15, relay: false }
  derived:
    - {
        name: natMapping,
        algo: nat-mapping-v1,
        description: "RFC 4787 mapping behaviour per transport and family",
      }
  notes: >-
    Server records in network/stun.jsonl (kinds stun and turn-auth); the client part (candidates,
    icecandidateerror) is W2's raw. Two probe IPs are required for natMapping.
```

`css-unconditional-preload` is a new defence id (the countermeasure proposed by the paper).

## 7. Scope

W4 added two paths outside its listed directories, both W4-only:

- `server/internal/probe`: the token keyring, `Observation`, `Sink` and the memory and directory
  sinks shared by the four probe packages.
- `server/cmd/nunchi-probes`: a standalone probe binary for the lab and for deployments that put
  the second STUN IP or the DNS name server on separate hosts. `nunchi-server` stays W3's.

`server/README.md` (package table) then needs two rows: `cmd/nunchi-probes` (standalone probes and
lab pages, W4) and `internal/probe` (probe token, observations, sinks, W4).

## 8. `.gitattributes`

`packages/css-probes/generated/**` holds the generated catalog and decode vectors (checked by tests,
skipped by Biome through the existing `!**/generated` rule). Marking it `linguist-generated=true`
keeps it out of review diffs.

## W3 integration

W3 wires the probes into `nunchi-server` and implements the sink:

| Piece       | Constructor / call                                                                                                                                       | Network                               |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Sink        | implement `probe.Sink`: append `obs.Record` + `\n` to `obs.File` in the bundle of the session with `Token(sid) == obs.Token`; keep or drop `Token == ""` | —                                     |
| Tokens      | `probe.NewKeyring(key, oldKeys...)`; `Token(sid)` when a session starts, `Matches(token, sid)`                                                           | —                                     |
| STUN/TURN   | `stun.NewServer(stun.Config{Instance, PublicIP, Secret, Sink}, udp3478, udp3479)`; second instance on another IP                                         | UDP 3478 (+3479) on two public IPs    |
| Credentials | `stun.Credentials(secret, token, now+10m)`, `stun.ICEServers(addrs, user, cred)` into the plan's `probes`                                                | —                                     |
| DNS         | `dnsauth.NewServer(dnsauth.Config{Zone, A, AAAA, Static, Keyring, Sink})`, `ServeUDP`, `ServeTCP`; `FetchHandler()` for host `*.r.<zone>`                | UDP/TCP 53; NS delegation of the zone |
| CSS         | `cssprobe.NewHandler(cssprobe.Config{Catalogs, Keyring, Sink})` at `/cp/`; `Snippet(token, version)` for pages                                           | front server HTTPS                    |
| QUIC        | `quiccap.New(quiccap.Config{Sink})`; `http3.Server{ConnContext: c.ConnContext, Handler: c.Middleware(tokenOf, mux)}`; `Serve(c.Wrap(udp443))`            | UDP 443, `Alt-Svc: h3=":443"` on TCP  |
| Derived     | `stun.ClassifyMapping`, `cssprobe.Decode` (item 3)                                                                                                       | —                                     |

`tokenOf` maps a request to the token of its session (sid cookie → `Token(sid)`). Until W3 lands,
`probe.DirSink` writes the same layout (`<root>/<token>/network/*.jsonl`), which the lab checks.

### Mapping onto W3's `store.Recorder` (draft #11)

W3's draft defines `store.Recorder` with `ObserveNonce(ctx, nonce, store.Observation)`, where an
observation of kind `K` becomes `network/K.jsonl`. `probe.Sink` maps onto it with a small adapter
in `cmd/nunchi-server`, so neither package imports the other:

```go
sink := probe.SinkFunc(func(ctx context.Context, o probe.Observation) error {
	kind := strings.TrimSuffix(path.Base(o.File), ".jsonl") // stun, dns, css-probes, quic
	return rec.ObserveNonce(ctx, o.Token, store.Observation{
		Kind: kind, Signal: o.Signal, At: time.Now(), Nonce: o.Token, Data: o.Record,
	})
})
```

The probe token should be registered as the session's join key when the session starts
(`keyring.Token(sid)`), not taken from the page nonce. The page nonce also protects `/collect`
against replays: placed in a DNS label it would reach the visitor's resolver, and anyone who saw it
there could claim it first and have the real payload answered with 409. The token cannot be used
for `/collect`, and its tag lets every probe reject foreign tokens without a store lookup.
Unattributed records (`Token == ""`) can go to an `ObserveConn` or be dropped.

For QUIC, the adapter can additionally store the decrypted `clientHello` as a
`store.CaptureQUICInitial` capture of the HTTP/3 connection (`OpenConn`, `AddCapture`, `BindConn`),
so `tlscap` derives JA4 with the `q` prefix from the same bytes as for TCP.

## Follow-ups (not in W4's first pull requests)

- DNSSEC validation probe: a signed zone with a deliberately broken name; validating resolvers
  return SERVFAIL for it.
- HTTP/3 SETTINGS: quic-go keeps only a map (order and `MAX_FIELD_SECTION_SIZE` are lost);
  needs an upstream hook or a qlog-based capture.
- TURN over TCP and TLS (`turn:...?transport=tcp`, `turns:`) for networks that block UDP.
- IPv6 in the lab; CGNAT-style port reuse tests for the attribution window.
- Catalog v2: interval bounds from lab data (`repro/envs`), and a probe for fractional layout units
  (Chromium and WebKit snap to 1/64 px, Gecko to 1/60 px). In the lab, Chromium loaded _both_
  intervals of a container sized `calc(1px / 3)` against a 0.33 px threshold, with a fixed width
  and with a shrink-wrapped one, so v1 leaves it out; `calc()` and trigonometric discriminators
  need another mechanism or the paper's published results.
- Per-IP rate limits on the public probe endpoints.
