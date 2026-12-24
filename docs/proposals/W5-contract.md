# W5 (analysis) contract proposals

Track W5 needs the following contract changes. Each item names the files to change, the change,
the reason and the tracks it affects. Until they land, `nunchi_analysis` reads the proposed files
when they exist and degrades gracefully when they do not.

**Status**: items 1 to 4 are accepted in nunchi-dev/nunchi#10 (`feat(contracts)!`, registry
0.3.0), which also declares the `akamaiH2`, `ja4t`, `ja4h` and `p0f` derived names of item 2.
Item 5 stays open: the collector tracks declare the raw fields as they implement each signal.
Item 6 comes from review round 1 (cross-derivation-path-5) and is open. Item 7 comes from review
round 4 (analysis-metrics-matching-3) and is deferred until match-v0 answers revisit tests.

## 1. Server-side signal records: `network/signals.jsonl`

- **Files**: `docs/specs/evidence-bundle.md` (layout table and "Recompute" section).
- **Change**: add `network/signals.jsonl`: one `SignalResult` per line, `ctx: "server"`, for every
  signal captured by the server (`net.*`, `storage.session-correlation`, the server side of
  `css.nojs-probes` and `media.ice`). `raw` holds the parsed fields declared in the registry
  (`raw:` of each entry), losslessly; the byte captures stay in the existing `network/*.bin` and
  `*.pcapng` files. Role `network-raw`.
- **Why**: consistency rules and visitor matching read parsed server-side values (TLS supported
  groups and GREASE, TCP TTL and MSS, IP intelligence, header values) and cite them as evidence.
  Without a parsed record, Python would have to re-implement the Go capture parsers, and the two
  could drift apart (plan §5.8: "same code at capture time and at recompute").
- **Affects**: W3 (writes), W4 (STUN, DNS and CSS-probe records), W5 (reads), W6 (replay).
- **Status**: accepted in nunchi-dev/nunchi#10.

## 2. Network adapter outputs: `derived/network.json`

- **Files**: `docs/specs/evidence-bundle.md` (layout table).
- **Change**: the capture server writes its adapter outputs to their own cache file instead of
  sharing `derived/fingerprints.json`:

  ```json
  {
    "algorithms": { "ja3": "ja3-v1", "ja3n": "ja3n-v1", "ja4": "ja4-v1", "peetprint": "peetprint-v1",
                    "akamaiH2": "akamai-h2-v1", "ja4t": "ja4t-v1", "p0f": "p0f-v1", "ja4h": "ja4h-v1" },
    "derivedVersion": 1,
    "values": { "ja3": "…", "ja4": "t13d1516h2_8daaf6152771_e5627efa2ab1", "akamaiH2": "1:65536;…|m,a,s,p" }
  }
  ```

  Value names follow the registry `derived` names (`ja3`, `ja3n`, `ja4`, `peetprint` for N3) plus
  `akamaiH2` (N4), `ja4t` and `p0f` (N2) and `ja4h` (N6), which the registry should declare.
- **Why**: one writer per derived file. Go owns the network adapters (`derived/network.json`),
  Python owns `derived/fingerprints.json` and `derived/anomalies.json`. The L4 network
  fingerprint and rule 2 consume `values`.
- **Affects**: W3 (writes), W5 (reads), W6 (recompute runs the Go adapters first, then Python).
- **Status**: accepted in nunchi-dev/nunchi#10.

## 3. Derived documents and the manifest `algorithms` map

- **Files**: `docs/specs/evidence-bundle.md` ("Recompute"), optionally a schema for derived
  documents.
- **Change**: make the formats in [`analysis/docs/api.md`](../../analysis/docs/api.md) normative:
  `derived/fingerprints.json` and `derived/anomalies.json` are `canonical_bytes(document) + "\n"`,
  carry `derivedVersion`, `suite` and `algorithms`, and the manifest's `algorithms` map receives
  `Derived.algorithms()` (including `"suite": "derive-v<N>"`), so `verify` knows which suite to
  rerun.
- **Why**: W6 compares recomputed files byte for byte; the suite must be recorded with the bundle.
- **Affects**: W3 (bundle writer copies the map), W5, W6.
- **Status**: accepted in nunchi-dev/nunchi#10.

## 4. Blob references in stored records

- **Files**: `docs/specs/evidence-bundle.md`.
- **Change**: in `client/signals.jsonl`, `blobRefs` hold the blob's SHA-256 (its content address
  in `client/blobs/<sha256>.<ext>`) instead of the payload-local ref (`b0`), or the payload's
  `blobs` table is stored next to the records.
- **Why**: derivations over binary artifacts (`pcmSha256`, `variantHashes`) must resolve a record's
  blobs from the bundle alone.
- **Affects**: W3 (ingest), W5, W6.
- **Status**: accepted in nunchi-dev/nunchi#10.

## 5. Raw fields analysis reads

- **Files**: `registry/signals.yaml` (`raw:` of the entries below), declared by the collector tracks.
- **Status**: analysis reads the W9 contract §2 shapes that W1 and W2 implement (PRs #33 to #37,
  #28 to #30) and the server records of W3 (#11); the table lists what it reads and what is
  still open. A missing field makes a layer component
  `null` or a rule `skipped`, never a wrong verdict.

| Signal                               | Fields analysis reads                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Producer | Open                                                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `env.navigator`                      | v2: `userAgent`, `platform`, `vendor`, `oscpu`, `languages`, `webdriver`, `plugins` (`{name, filename, description, mimeTypes}`)                                                                                                                                                                                                                                                                                                                                               | W1       |                                                                                                                   |
| `env.uach`                           | v2: `brands`, `platform`; `highEntropy.architecture`, `highEntropy.model`; `highEntropyExtra.fullVersionList`                                                                                                                                                                                                                                                                                                                                                                  | W1       |                                                                                                                   |
| `env.hardware`, `env.intl`           | `hardwareConcurrency`, `deviceMemory`, `maxTouchPoints`; `timeZone`                                                                                                                                                                                                                                                                                                                                                                                                            | W1       |                                                                                                                   |
| `env.privacy-traces`                 | `brave`, `isBrave` (verdict label `brave-farbling`); `privateMode` (always null from the SDK)                                                                                                                                                                                                                                                                                                                                                                                  | W1       | no private-mode estimate: lenient private-mode matching has no input                                              |
| `env.device-apis`                    | `battery`, `pressure`, `gamepads`, `devicePosture`, `windowControlsOverlay` (kept out of hashes)                                                                                                                                                                                                                                                                                                                                                                               | W1       |                                                                                                                   |
| `css.media-queries`                  | `matches` (query string to `true`, `false` or `null`)                                                                                                                                                                                                                                                                                                                                                                                                                          | W1       |                                                                                                                   |
| `engine.math`                        | `nanSignByte`, `results` (W9 expression ids to jsvalue)                                                                                                                                                                                                                                                                                                                                                                                                                        | W1       |                                                                                                                   |
| `engine.es-features`                 | `present` (the probe list is the registry `params.features`)                                                                                                                                                                                                                                                                                                                                                                                                                   | W1       |                                                                                                                   |
| `engine.context-consistency`         | one record per context: `globalScope`, `userAgent`, `languages`, `hardwareConcurrency`, `timeZone` and the rest                                                                                                                                                                                                                                                                                                                                                                | W1       | report the SharedWorker run as ctx `sharedworker` (below)                                                         |
| `engine.lie-detection`               | `members[]` (`native`, `shadowedOnInstance`, `stackNamesExtension`), `toStringNative`, `cleanFrameMismatches`                                                                                                                                                                                                                                                                                                                                                                  | W1       |                                                                                                                   |
| `ext.automation`                     | `webdriver`, `webdriverDefinition`, `globalMarkers`, `documentMarkers`, `notificationPermission`, `notificationQueryState`, `headlessToken`                                                                                                                                                                                                                                                                                                                                    | W1       |                                                                                                                   |
| `behavior.page-activity`             | `eventCounts` (`{type: {trusted, untrusted}}`)                                                                                                                                                                                                                                                                                                                                                                                                                                 | W1       |                                                                                                                   |
| `behavior.pointer-dynamics`          | `untrusted`                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | W1       | movement features need the `events` blob (blob access, later)                                                     |
| `render.webgl-params`                | one WebGL 1 context: `unmaskedVendor`, `unmaskedRenderer`, `vendor`, `renderer`, `extensions`, `shaderPrecisions`, `parameters`; `webgl2.extensions`                                                                                                                                                                                                                                                                                                                           | W2       |                                                                                                                   |
| `render.webgpu`                      | `adapters[].info` (`vendor`, `architecture`, `device`, `description`)                                                                                                                                                                                                                                                                                                                                                                                                          | W2       |                                                                                                                   |
| `render.fonts`                       | v2: `probeSets` (`baseline`, `fonts`; installed fonts derived on the server, `fonts-detected-v1`)                                                                                                                                                                                                                                                                                                                                                                              | W2       |                                                                                                                   |
| `audio.speech-voices`                | `voices[]` (`name`, `lang`, `localService`, `default`, `voiceURI`)                                                                                                                                                                                                                                                                                                                                                                                                             | W2       |                                                                                                                   |
| `audio.codecs`, `media.video-codecs` | `canPlayType` (MIME type to `probably`, `maybe` or empty), `mediaSource` (MIME type to boolean)                                                                                                                                                                                                                                                                                                                                                                                | W2       |                                                                                                                   |
| `media.ice`                          | `candidates[]` (`type`, `address`)                                                                                                                                                                                                                                                                                                                                                                                                                                             | W2       |                                                                                                                   |
| `net.ip.intel`                       | `ip`, `country`, `hosting` and `asnType` (`hosting`), `asOrg`, `tor`, `vpn`, `proxy` (`null` when no list is configured)                                                                                                                                                                                                                                                                                                                                                       | W3       | no open source gives an IANA time zone: R08 compares the zone's countries (tzdata) with `country`                 |
| `net.tcp.syn`                        | `ttl`, `mss`                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | W3       |                                                                                                                   |
| `net.http.headers`                   | `headers` in wire order (`[name, value]` pairs as W3 writes them, or `{name, value}` objects)                                                                                                                                                                                                                                                                                                                                                                                  | W3       |                                                                                                                   |
| `net.http2.frames`                   | `pseudoHeaderOrder`                                                                                                                                                                                                                                                                                                                                                                                                                                                            | W3       |                                                                                                                   |
| `net.dns.resolver`                   | W4's `observations` (`type`, `seq`, `qname`, `host`, `resolver`; any `refused` record, or a `dns` count in `network/dropped.json`, leaves R11 without a verdict); `resolverNetworks` (`network`, `asn`, `country`)                                                                                                                                                                                                                                                             | W4, W3   | `resolverNetworks` approved (below); the EDNS Client Subnet is not read, since a spoofed first query can forge it |
| `css.nojs-probes`                    | none: R25 reads the decode result `cssBits` in `derived/network.json` (`values`, `preload`, `catalog`, `version`; not `controlsLoaded`, since the decoder leaves out each probe whose own control did not load; R25 also needs a `control.background` request in `network/css-probes.jsonl` under the nonce of the payload with the latest `css.media-queries` record, and no `css-probes` count in `network/dropped.json`) and pins the conditions of catalog `nunchi-css` v1 | W4       | settled: W4 writes `{catalog, version, loads}`; a new catalog version needs a new rule version                    |

- **SharedWorker context**: the SDK runs the context snapshot (`engine.context-consistency`) in a
  dedicated and in a shared worker and labels both `ctx: "worker"`, so two records share one
  `(id, ctx)` key. Analysis files a `worker` record whose `globalScope` names a
  `SharedWorkerGlobalScope` under context `sharedworker`. Proposal: add `sharedworker` to the
  execution contexts (`schemas/collect-payload.schema.json`, the SDK `ExecContext`, the registry
  `contexts` of `engine.context-consistency`) so that every consumer sees two distinct records.
- **Resolver networks** (`net.dns.resolver`), **approved** by the main session (N8). W4 declares
  the field in #22 and the bundle writer fills it (W3, `ingest/records.go`): one entry per
  resolver network of the recorded queries, `{network, address, asn, asOrg, country}`, each null
  when unknown. The IP-intelligence sources that filled the entries are one top-level `sources`
  list of the record (`net.ip.intel`'s shape), not a member of each entry. R11 reads `network`,
  `asn` and `country` only. The report's `dns` value is the main session's and W3's call. The
  proposal as written: R11 needs the resolver's country, and telling one
  public resolver's egress networks from queries of other operators needs their ASN; the record
  holds addresses only. Proposal: add to the registry `raw:` of N8
  `{ name: resolverNetworks, type: "object[]", description: "IP data of every resolver network the recorded queries came from (IPv4 /24, IPv6 /48, the networks W4's cap counts), in order of first appearance in observations: network (CIDR), address (the source address of the network's first query, the one looked up), asn, asOrg and country (ISO 3166-1 alpha-2), each null when the configured sources do not say. Looked up in the sources of net.ip.intel when the record is written" }`.
  The bundle writer builds the record (W3, `ingest/records.go`) and has the IP data: the report's
  `dns` value looks the resolver up the same way. Until then R11 is skipped (`missing-input`).
  How analysis reads the unauthenticated observations: analysis/docs/rules.md, R11.
- **Affects**: W1, W2, W3, W4 (collectors), W5, W6 (replay), W9 (adapters read the same fields).

## 6. JSON nesting limit

- **Files**: `docs/specs/collect-payload.md` (ingest limits), the description of
  `schemas/collect-payload.schema.json`, `docs/specs/evidence-bundle.md` (bundle files).
- **Change**: a payload, and every bundle file, nests arrays and objects at most **64** levels deep
  (`[]` is one level; a scalar at the top is zero). Ingest answers a deeper payload with 400 before
  it stores anything, like any other invalid payload.
- **Why**: without a limit the JSON stacks disagree. Go's `encoding/json` accepts 10,000 levels and
  canonjson has no limit, while Python's parser and the recursive code after it stop near 1,000
  levels. A payload that ingest stores but analysis cannot read leaves the session without
  fingerprints and verdicts, and a client could do that on purpose. The raw values of the
  registered signals nest far less than 64 levels.
- **Analysis side** (done): `nunchi_analysis.evidence.MAX_JSON_DEPTH = 64`. `read_json` (every
  bundle file) and `evidence_from_payloads` refuse deeper input.
- **Affects**: W3 (ingest), W6 (the reproducibility readers), W9 (`RawEvidence`), main (spec text).

## 7. Why a score-based revisit comparison did not link

**Status: accepted** with the capture server's match-v0 (server/internal/match), which now
answers revisit tests whose visits both have a matching profile. Round 5 deferred it to a separate
contract PR; it lands in the same PR as the server change so that the schema never lacks a member
the server sends. The schema, the spec text and the example are as below.

- **Files**: `schemas/visitor-report.schema.json` (`$defs/revisitResult`), the revisit result
  table in `docs/specs/visitor-report.md`, `schemas/examples/revisit-result.example.json`.
- **Change**: add a required member `held` to `$defs/revisitResult`, `null` in
  `revisit-layers-v1` like `score` and `thresholds`:

  ```json
  "held": {
    "description": "Why a score-based comparison did not link (match-v0 LinkDecision.held, analysis/docs/matching.md); empty for same-visitor; null in revisit-layers-v1.",
    "oneOf": [
      { "type": "null" },
      {
        "type": "array",
        "items": {
          "type": "string",
          "pattern": "^(hardware-(differs|one-sided|noise|unverified):[A-Za-z][A-Za-z0-9]*|hardware-absent|private-mode|score)$"
        }
      }
    ]
  }
  ```

  The example gains `"held": null`.
- **Why**: since review round 4, `match-v0` (PR #15) links by fingerprint only when hardware-bound
  evidence agrees (canvas, WebGL renderer and parameters) and otherwise holds the visitor as a
  candidate (`probable`, which maps to `probable-link`). The main session asked that reports and
  checks show why a candidate was not linked; `LinkDecision.held` carries it, but
  `revisitResult` has no member for it (`additionalProperties: false`), though `score` and
  `thresholds` already anticipate a score-based comparison.
- **Affects**: W3 (the capture server answers revisit tests), W7 (the report UI shows the
  reasons), main (schema and spec text). Nothing changes while `revisit-layers-v1` answers.

## CI

No change needed: the `python` job already runs `ruff` and `pytest` for `analysis/**`.
