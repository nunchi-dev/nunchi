# Evidence bundle specification

An evidence bundle stores everything observed during one session losslessly, so that every derived
value can be recomputed, replayed or audited later. Manifest schema:
[`schemas/evidence-bundle.schema.json`](../../schemas/evidence-bundle.schema.json).

## Layout

```
<bundle>/
  manifest.json                 manifest (this spec)
  client/signals.jsonl          one SignalResult per line, raw values exactly as received
  client/payloads/<payloadId>.json
                                every accepted payload envelope, one per segment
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
mtime 0, uid/gid 0). No two paths of a bundle differ only in letter case, so that a bundle can be
stored as a directory on a case-insensitive file system: names are fixed by this layout or built
from lowercase identifiers (`<sha256>`, `<payloadId>`).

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

- **Format.** [Canonical JSON](#canonical-json) followed by a single line feed, like every JSON
  document of a bundle. Equal inputs give byte-identical files.
- **Versions.** Every document carries `derivedVersion` (format version, 1) and `algorithms`, a map
  from slot or output name to algorithm id. The analysis documents also carry `suite`.
- **Algorithm ids** have the form `<name>-v<N>` and are frozen once released on `main`: any
  behaviour change, bug fixes included, ships as `<name>-v<N+1>`, and the old version stays
  available so stored bundles keep recomputing bit for bit. A suite (`derive-v<N>`) pins one id per
  slot of the analysis pipeline.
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

| Data                  | Media type                                 | Notes                                                                                           |
| --------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Canvas readback       | `image/png`                                | `toDataURL` bytes as returned by the browser                                                    |
| Canvas pixels         | `application/vnd.nunchi.rgba8`             | `getImageData` RGBA8, row-major, width and height in the raw record                             |
| Audio samples         | `application/vnd.nunchi.pcm-f32le`         | float32 little-endian; rate and channels in the registry `params`; WAV is an export format only |
| Packets               | `application/vnd.tcpdump.pcap` / pcapng    | SYN and, where enabled, handshake packets                                                       |
| TLS ClientHello       | `application/octet-stream`                 | handshake message with records reassembled                                                      |
| Structured raw values | `application/x-ndjson`, `application/json` | canonical JSON (below): numbers in shortest round-trip form                                     |

## Canonical JSON

Every JSON document and every JSON Lines record in a bundle uses one canonical serialisation, so
that equal values give equal bytes and equal digests in every language: `manifest.json`,
`client/signals.jsonl`, `client/payloads/*.json`, every `network/*.jsonl` (server-side records and
observation logs) and every file under `derived/`.

- The form is RFC 8785 (JSON Canonicalization Scheme): object members sorted by the UTF-16 code
  units of their names, no insignificant whitespace, numbers as ECMAScript `Number#toString` writes
  them (the shortest round trip: `1`, `0.1`, `1e-7`, `1e+21`; `-0` becomes `0`), and strings as
  `JSON.stringify` escapes them: `\"`, `\\` and the short escapes `\b`, `\f`, `\n`, `\r`, `\t`;
  other control characters as `\u` with four lowercase hex digits; every other character as
  literal UTF-8. It is the form `envDigest` is computed over ([dedup](dedup.md)). Non-finite
  numbers have no JSON form; they travel as blobs.
- A writer emits the members itself, in sorted order. Serialising an ECMAScript object whose keys
  were inserted in sorted order is not canonical: ECMAScript enumerates array-index names (`"9"`,
  `"10"`) first, in numeric order, whatever the insertion order, where the canonical order is
  `"10"`, `"9"`. The shared vectors below include such names.
- Bundle JSON is I-JSON (RFC 7493), which RFC 8785 builds on: strings and member names are valid
  Unicode. Unpaired surrogates (`\ud800` without its low half) and invalid UTF-8 have no canonical
  form; writers refuse them instead of rewriting them, and ingest rejects such payloads (see
  [collect payload](collect-payload.md#number-and-binary-encoding)). Values the server takes from
  wire bytes that are not valid UTF-8, such as HTTP header values, have each invalid byte replaced by
  U+FFFD in their record; the exact bytes stay in the capture files under `network/`.
- Large integers mean the nearest double, as in `JSON.parse`: `123456789012345680000` is how
  ECMAScript writes the double closest to 123456789012345678901, and it stays that way.
- A JSON file is the canonical text followed by one line feed. A JSON Lines file holds one
  canonical record per line, each followed by a line feed.
- Limits apply to this form. Each file listed above nests arrays and objects at most 64 levels
  deep and holds at most 64 MiB; readers treat a file past either limit as malformed
  ([limits on bundle files](#limits-on-bundle-files)). The
  [payload limits](collect-payload.md#limits) count a payload at the size of its canonical text
  when that is larger than its decompressed body, because the canonical text is what ingest
  stores.
- "Exactly as received" preserves values, not bytes: ingest keeps every member and every value the
  client sent, numbers with their exact IEEE-754 value, but not the client's whitespace, member
  order or escaping.
- Shared test vectors: [`schemas/examples/canonical-json.vectors.json`](../../schemas/examples/canonical-json.vectors.json),
  checked by `pnpm registry:validate` and by the Go and Python implementations. A vector gives
  either an `input` value or a `json` text to parse first, and the expected `canonical` text;
  `invalid` lists JSON texts every implementation must refuse.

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
- **Replay** reproduces server-side results without a live client:
  - The payload envelopes, sent through ingest in replay mode, rebuild the client part byte for
    byte: the `client/` files and `segments`.
  - The replaying connection is not evidence and adds no network file.
  - The network captures and observation files are fed back through the capture parsers instead.
    They reproduce `derived/network.json` and the `network/signals.jsonl` records, except one
    input of `storage.session-correlation`: the nonces of the payloads, which only the payload
    envelopes hold. That record needs both halves.
- **Regenerate**: for `repro: emulator` signals, a pinned environment from `repro/envs/` must
  produce identical raw values; the bundle diff tool reports any signal that changed.

## Deduplication

- Ingest appends one segment per accepted payload; a repeated `(sid, payloadId)` never creates a
  second segment, and `delta` or `heartbeat` payloads extend the session's existing bundle. Each
  accepted payload also leaves its envelope (below).
- Within a bundle, identical content observed several times (the same ClientHello on several
  connections) is one file with `occurrences`.
- The server's store keeps every blob once, keyed by SHA-256, across bundles. An exported bundle
  copies the referenced content in and stays self-contained.

See [duplicate-collection prevention](dedup.md).

## Payload envelopes

`client/payloads/<payloadId>.json` holds each accepted payload in canonical form: the whole
envelope, signals included, with only the inline `data` of `encoding: base64` blobs removed (their
content is stored once under `client/blobs/`). Role `client-raw`, media type `application/json`,
one file per segment. `client/signals.jsonl` stays the record stream of every segment, merged in
segment order.

The file name is the payload's `payloadId`, a UUID in its canonical form: 36 characters with
lowercase hexadecimal digits. The schemas accept no other spelling (upper case, `urn:uuid:`), so
ids that are equal as UUIDs are equal as strings, and two segments can never differ only in the
letter case of their file names.

The envelopes keep what the merged records alone lose: which segment a record came from and the
envelope fields `skipped` (the absence of a signal is never ambiguous), `envDigest`, `nonce`,
`planId`, `startedAt`, `finishedAt` and `page`. They let the client part of a bundle be replayed
segment by segment.

An envelope is never deeper or larger than the payload it stores: it nests at most 56 levels, as
a payload may, and it is no larger than the payload's canonical text, which the payload limits
count. The envelopes of one session hold at most 16 MiB together
([collect payload](collect-payload.md#limits)), so each stays within the
[limits on bundle files](#limits-on-bundle-files).

## Ingest replay mode

Sending a bundle's payload envelopes through ingest again rebuilds the bundle's **client part**:
every file under `client/`, byte for byte, and the manifest's `segments`. The capture server has a
replay mode for this, for tests and lab use only:

- It is off by default and enabled only by an explicit flag. It works on loopback listeners only:
  in replay mode the server refuses to start when asked to bind a non-loopback address.
- Replayed requests carry `X-Nunchi-Replay: 1`; a replayed payload also carries
  `X-Nunchi-Received-At`, the segment's original `receivedAt` (RFC 3339).
- Ingest accepts the stored `sid` and `nonce` (a replayed session has no server-issued nonce) and
  takes `receivedAt`, and `createdAt` for a new bundle, from `X-Nunchi-Received-At` instead of its
  clock.
- Blobs are replayed with their payload. An inline blob travels in the envelope, its `data`
  restored from `client/blobs/`. A blob sent with `encoding: upload` is sent to the blob endpoint
  again, after the payload that references it and authorised by that payload's `sid` and `nonce`.
- The replaying connection is not evidence. Ingest does not bind the connection of a replayed
  request to the session, so nothing observed on it (its request head, addresses, IP lookup or
  round-trip samples) enters the bundle: the loopback client that replays is not the visitor.
- Idempotency is unchanged: a repeated `(sid, payloadId)` is answered with
  `200 {"status": "duplicate"}` and adds no segment.
- Limits are unchanged: a replayed payload is checked against the payload and session limits
  ([collect payload](collect-payload.md#limits)) like any other. It nests at most 56 levels and
  counts at its canonical size; the replay tools send each payload as canonical text, the form
  ingest stored it in.
- Bundles with `origin: synthetic` are never replayed: environment-emulator output stays in the
  offline pipeline, and the tools that send payloads refuse it
  ([ADR 0007](../adr/0007-environment-emulator.md)). Verify, check and recompute take it.

Envelope replay does not rebuild the rest of the bundle:

- `network/` files record the connections of the original session, which the envelopes do not
  carry. They are replayed through the capture parsers
  ([above](#recompute-replay-regenerate)); a replayed session has no network evidence of its own.
  The `storage.session-correlation` record also takes the payload nonces from the envelopes, so
  it needs both halves.
- `derived/` files follow from both parts and are rebuilt by recompute.
- `createdAt` of the rebuilt bundle is its first segment's `receivedAt`. The original session may
  have started earlier, so `createdAt` is not part of the comparison.

The replay tools in `repro/` send the envelopes and uploaded blobs of a bundle in segment order
this way and then compare the client part: the `files` entries under `client/` (path, digest, size
and media type) and the `segments` of the rebuilt bundle must equal the original's.

## Privacy

Visitor bundles contain personal data. They are encrypted at rest, retained for a bounded period
(default 30 days for raw files, recorded in `retainUntil`) and access-logged. Only `lab` and
`synthetic` bundles may be used as public fixtures.
