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
  network/syn.pcapng            TCP SYN packet(s)
  network/tls-clienthello.bin   raw ClientHello handshake message
  network/h2-preface.bin        HTTP/2 client preface and initial frames
  network/h1-request.bin        raw HTTP/1.1 request head
  network/quic-initial.bin      QUIC Initial (decrypted CRYPTO frames and transport parameters)
  network/dns.jsonl             resolver probe observations
  network/stun.jsonl            STUN/TURN transactions
  network/rtt.jsonl             round-trip samples
  derived/fingerprints.json     cache: hashes, fingerprints, verdicts (always recomputable)
  derived/anomalies.json        cache: consistency-rule hits
```

Bundles are stored as directories or as deterministic `.tar.zst` archives (entries sorted by path,
mtime 0, uid/gid 0).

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

## Manifest

| Field                                    | Meaning                                                                                                                                                  |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bundleVersion`                          | Format version (1).                                                                                                                                      |
| `sessionId`, `createdAt`, `consentLevel` | Session identity, creation time and consented tier.                                                                                                      |
| `origin`                                 | `visitor` (real traffic, personal data), `lab` (operator-controlled devices) or `synthetic`.                                                             |
| `sdk`, `server`                          | Version and build hash of the producing builds.                                                                                                          |
| `registryVersion`, `collectors`          | Registry version and the version of every collector that contributed.                                                                                    |
| `algorithms`                             | Versions of the derivation algorithms used for `derived/`.                                                                                               |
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
  `algorithms`. Tools must be able to rebuild it bit-for-bit; a mismatch is a bug.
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
