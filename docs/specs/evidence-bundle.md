# Evidence bundle specification

An evidence bundle stores everything observed during one session losslessly, so that every derived
value can be recomputed, replayed or audited later. Manifest schema:
[`schemas/evidence-bundle.schema.json`](../../schemas/evidence-bundle.schema.json).

## Layout

```
<bundle>/
  manifest.json                 manifest (this spec)
  client/signals.jsonl          one SignalResult per line, raw values exactly as received
  client/blobs/<sha256>.<ext>   binary artifacts referenced by the payload
  network/signals.jsonl         one SignalResult per line (ctx "server"): parsed server-side signals
  network/syn.pcapng            TCP SYN packet(s)
  network/tls-clienthello.bin   raw ClientHello handshake message
  network/h2-preface.bin        HTTP/2 client preface and initial frames
  network/h1-request.bin        raw HTTP/1.1 request head
  network/quic-initial.bin      QUIC Initial (decrypted CRYPTO frames and transport parameters)
  network/dns.jsonl             resolver probe observations
  network/stun.jsonl            STUN/TURN transactions
  network/rtt.jsonl             round-trip samples
  derived/network.json          cache (capture server): network adapter outputs
  derived/fingerprints.json     cache (analysis): signal hashes, identifier layers, derivations
  derived/anomalies.json        cache (analysis): consistency-rule hits
```

Bundles are stored as directories or as deterministic `.tar.zst` archives (entries sorted by path,
mtime 0, uid/gid 0).

## Records

- `client/signals.jsonl` holds the client's `SignalResult` records exactly as received
  ([collect payload](collect-payload.md)). `blobRefs` are SHA-256 content addresses: each one
  resolves to `client/blobs/<sha256>.<ext>`, so a record's binary artifacts are found from the
  bundle alone.
- `network/signals.jsonl` holds one record per signal captured on the server: `net.*`,
  `storage.session-correlation`, the server side of `css.nojs-probes` and `media.ice`. A record has
  the `SignalResult` shape with `ctx: "server"`, and `raw` holds the parsed fields declared in the
  registry entry (`raw:`) losslessly. The byte captures stay in the other `network/` files, so a
  parser change can be replayed against them.

## Derived documents

Every file under `derived/` has exactly one writer:

| File                        | Writer            | Contents                                                                                                      |
| --------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------- |
| `derived/network.json`      | capture server    | Network adapter outputs: `ja3`, `ja3n`, `ja4`, `peetprint`, `akamaiH2`, `p0f`; `ja4t` and `ja4h` when enabled |
| `derived/fingerprints.json` | analysis pipeline | Normalized-signal hashes (L1), identifier layers (L2 to L4) and registry-declared derivations                 |
| `derived/anomalies.json`    | analysis pipeline | Consistency-rule hits with their evidence                                                                     |

- **Format.** Canonical JSON in UTF-8 followed by a single line feed: keys sorted by UTF-16 code
  units, no insignificant whitespace, numbers in ECMAScript `Number#toString` form (the canonical
  form used for `envDigest`). Equal inputs give byte-identical files.
- **Versions.** Every document carries `derivedVersion` (format version, 1) and `algorithms`, a map
  from slot or output name to algorithm id. The analysis documents also carry `suite`.
- **Algorithm ids** have the form `<name>-v<N>` and are frozen once released on `main`: any
  behaviour change, bug fixes included, ships as `<name>-v<N+1>`, and the old version stays
  available so stored bundles keep recomputing bit for bit. A suite (`derive-v<N>`) pins one id per
  slot of the analysis pipeline. A record of a signal for which `main` has no collector and
  no capture module is not an input yet. How an id reads such a record may change in place, as
  long as its output for every bundle without one stays byte-identical.
- **`derived/network.json`** uses the registry's `derived` names as keys. JA4T and JA4H are JA4+
  methods under the FoxIO License 1.1 and are written only when JA4+ is enabled:

  ```json
  {
    "algorithms": {
      "akamaiH2": "akamai-h2-v1",
      "ja3": "ja3-v1",
      "ja3n": "ja3n-v1",
      "ja4": "ja4-v1",
      "p0f": "p0f-v1",
      "peetprint": "peetprint-v1"
    },
    "derivedVersion": 1,
    "values": {
      "akamaiH2": "1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p",
      "ja4": "t13d1516h2_8daaf6152771_e5627efa2ab1"
    }
  }
  ```

  (Shown indented for reading; the stored file is canonical.) The analysis pipeline documents the
  structure of its two files with the `nunchi_analysis` package.

## Lossless formats

| Data                  | Media type                                 | Notes                                                                                                                                                                                           |
| --------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canvas readback       | `image/png`                                | `toDataURL` bytes as returned by the browser                                                                                                                                                    |
| Canvas pixels         | `application/vnd.nunchi.rgba8`             | RGBA8, row-major, width and height in the raw record; rows in the order the API returned them: `getImageData` top row first, WebGL `readPixels` bottom row first (`rowOrder` in the raw record) |
| Audio samples         | `application/vnd.nunchi.pcm-f32le`         | float32 little-endian, one blob per channel, listed in channel order by the raw record; rate and channels in the registry `params`; WAV is an export format only                                |
| Float arrays          | `application/vnd.nunchi.f32le`             | float32 little-endian values that are not samples (FFT bins, analyser time-domain data); length in the raw record; bundle extension `.f32`                                                      |
| Event streams         | `application/vnd.nunchi.events-f64le`      | float64 little-endian, row-major; columns in the raw record (`columns`, `rows`); bundle extension `.f64`                                                                                        |
| Packets               | `application/vnd.tcpdump.pcap` / pcapng    | SYN and, where enabled, handshake packets                                                                                                                                                       |
| TLS ClientHello       | `application/octet-stream`                 | handshake message with records reassembled                                                                                                                                                      |
| Structured raw values | `application/x-ndjson`, `application/json` | numbers in shortest round-trip form                                                                                                                                                             |

## Limits on bundle files

These limits apply to the JSON and JSON Lines files that the bundle's writers produce:
`manifest.json`, every such file under `client/` and `network/` (records, stored payloads,
connections and probe observations), and every file under `derived/`. Client blobs are not among
them (see below). Each of these files:

- nests arrays and objects at most **64** levels deep (`[]` is one level), and
- is at most **64 MiB**.

Readers treat a file that breaks either limit as malformed, and they accept every file within both:
a reader sets no tighter limit of its own, on elements, string length or anything else. Writers
keep within them as follows:

- **Client files.** A payload nests at most 56 levels, and a session's payload bodies together
  hold at most 16 MiB, counted as the [collect payload limits](collect-payload.md#limits) count
  them. The files that ingest writes from them stay within both limits.
- **Network files.** The capture server bounds what it stores for each observation, for each
  connection and, counted in bytes over the session's whole lifetime, for each session. A session
  kept for 30 days after an opt-in gains no room from that. So no network file passes either
  limit, however long probes keep arriving, and neither does `derived/network.json`, which the
  capture server computes from them.
- **Documents that embed values from records.** This covers the analysis pipeline's derived files
  and the visitor report built from them. A value from a record is a raw value, a member of one,
  or a copy built from one, such as a normalized string. Such a document places it at most 7
  levels deeper than it sits in its payload or, for a network value, in its network record, which
  the capture server keeps within 56 levels. How much of the value it holds depends on where it
  goes:
  - Where the document's schema allows the digest form, the document embeds the value in full when
    the value's canonical form is at most 4 KiB, and otherwise puts `{"$digest": …, "bytes": n}` in
    its place: `bytes` is the size of that canonical form and `$digest` the lowercase hex of its
    SHA-256. The digest form is one level deep, so the document stays within 64 levels either way.
    The member name `$digest` is reserved for it: a value that holds an object with a `$digest`
    member, at any depth, is put in digest form whatever its size, so every such object in these
    documents is a digest.
  - Rule `params` and an adapter gap's `field` and `detail` are display text, and their schemas
    allow only strings, numbers, booleans and null, or arrays of them. There a string longer than
    256 characters, or than the field's `maxLength` when that is smaller, is cut to that many
    characters, the last of which is `…` (U+2026), and an array keeps its first 64 items.
    Characters are Unicode code points, as JSON Schema's `maxLength` counts them.
  - Adapter entries, in `derived/adapters.json` as in the report, follow the
    [visitor report's component rule](visitor-report.md#components) instead: a component whose
    canonical JSON is over 256 bytes is replaced by the report's own digest. An adapter treats a
    raw value that holds an object with a `$digest` member as malformed for its field, as it treats
    an unknown `$js` tag, so no component passes for a digest.
  - Identifiers and single copies are written whole: each adapter entry's `value`, the identifier
    it computed (an Akamai fingerprint, for one), and the visitor report's browser and network
    layers, which show each value they take from the records once. The collect limits and the
    network-file limits bound them.

  The full value stays in the client or network records.
- **One analysis.** The analysis pipeline hands its derived files for a session, and the index
  entries sent with them, to the capture server together. They total at most 32 MiB, and the
  capture server's derived upload accepts any analysis within that. Since large values are
  digested or cut, an analysis grows with the number of signals, rules and adapters, not with the
  size of the values a client sends. A suite keeps within 32 MiB for every session the collect
  limits allow.
- **Test vectors.** The cross-component vectors include a payload exactly 56 levels deep whose
  deepest value is one that rules cite and adapters copy, and a session at the collect limits whose
  cited values are as large as those limits allow. Every document built from them, and the visitor
  report, stay within the limits here, and the capture server's derived upload accepts them.

Client blobs (`client/blobs/*`) are opaque bytes whatever their media type. Readers must not
require a blob to be valid JSON or bound its nesting; they check only its digest and size.

## Manifest

| Field                                    | Meaning                                                                                                                                                  |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bundleVersion`                          | Format version (1).                                                                                                                                      |
| `sessionId`, `createdAt`, `consentLevel` | Session identity, creation time and consented tier.                                                                                                      |
| `origin`                                 | `visitor` (real traffic, personal data), `lab` (operator-controlled devices) or `synthetic`.                                                             |
| `sdk`, `server`                          | Version and build hash of the producing builds.                                                                                                          |
| `registryVersion`, `collectors`          | Registry version and the version of every collector that contributed.                                                                                    |
| `algorithms`                             | Union of the derived documents' `algorithms` maps, plus `suite`: the analysis suite (`derive-v<N>`) that produced `derived/`.                            |
| `env`                                    | Environment spec (`schemas/env-spec.schema.json`); lab and synthetic bundles only.                                                                       |
| `segments`                               | Payloads ingested into the bundle, one per `payloadId`: `mode`, `planId`, `receivedAt`, `attempt`.                                                       |
| `retainUntil`                            | Raw files may be deleted after this time. Required for `visitor` bundles.                                                                                |
| `grantedPermissions`                     | Permissions granted through the consent UI when the bundle was recorded.                                                                                 |
| `files`                                  | Every file except `manifest.json`: `path`, `sha256`, `mediaType`, `bytes`, `role`, and `occurrences` when identical content was observed more than once. |
| `merkleRoot`                             | Merkle root over `files` (below).                                                                                                                        |
| `signature`                              | Optional Ed25519 signature over the 32 Merkle-root bytes.                                                                                                |

## Merkle root

1. Sort `files` by `path` (byte-wise UTF-8 order).
2. Leaf hash: `SHA-256(0x00 || UTF-8(path) || 0x00 || fileDigest)`, where `fileDigest` is the
   32-byte SHA-256 of the file contents.
3. Parent hash: `SHA-256(0x01 || left || right)`. Build the tree level by level; when a level has
   an odd number of nodes, the last node is promoted unchanged to the next level.
4. `merkleRoot` is the lowercase hex of the final node. A bundle with one file has the leaf hash as
   its root.

The domain-separation prefixes prevent leaf and node hashes from colliding. The root lets an
operator prove that a single file (for example the ClientHello bytes in a fraud dispute) belongs to
an unmodified bundle without disclosing the others.

## Recompute, replay, regenerate

- **Recompute**: every file under `derived/` is a pure function of the raw files and the versions in
  `algorithms`. Recompute runs the network adapters (`derived/network.json`) first, then the
  recorded analysis suite. Tools must be able to rebuild every file byte for byte; a mismatch is a
  bug.
- **Replay**: the network files can be fed back through the capture parsers, and
  `client/signals.jsonl` through ingest, to reproduce server-side results without a live client.
- **Regenerate**: for `repro: emulator` signals, a pinned environment from `repro/envs/` must
  produce identical raw values; the bundle diff tool reports any signal that changed.

## Deduplication

- Ingest appends one segment per accepted payload; a repeated `(sid, payloadId)` never creates a
  second segment, and `delta` or `heartbeat` payloads extend the session's existing bundle.
- Within a bundle, identical content observed several times (the same ClientHello on several
  connections) is one file with `occurrences`.
- The server's store keeps every blob once, keyed by SHA-256, across bundles. An exported bundle
  copies the referenced content in and stays self-contained.

See [duplicate-collection prevention](dedup.md).

## Privacy

Visitor bundles contain personal data. They are encrypted at rest, retained for a bounded period
(default 30 days for raw files, recorded in `retainUntil`) and access-logged. Only `lab` and
`synthetic` bundles may be used as public fixtures.
