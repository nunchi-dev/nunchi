# Replay

Feeds stored evidence back through the pipeline without a live client (plan §6.7, §10.4).

## Client payloads

Every accepted payload envelope is stored as `client/payloads/<payloadId>.json`, one per segment
(proposal, item 1), so multi-segment bundles (`full`, then `delta` and `heartbeat`) replay segment
by segment. A `payloadId` is a lowercase UUID; the tools refuse any other spelling.

Replaying the envelopes rebuilds the **client part** of a bundle and nothing else
([evidence bundle](../../docs/specs/evidence-bundle.md#ingest-replay-mode)): every file under
`client/`, byte for byte, and the manifest's `segments`. The comparison covers exactly that: the
`files` entries under `client/` (path, digest, size, media type) and `segments`. Network files
record the connections of the original session and are replayed through the capture parsers
(below), derived files are rebuilt by recompute, and `createdAt` may be earlier than the first
payload, so none of them is compared, and neither is the Merkle root, which covers all files.

- `nunchi replay --bundle B` (Python, [`../python`](../python)) re-ingests the envelopes with the
  reference assembler, keeping each segment's `receivedAt`, and compares the client part with the
  stored one. `--out DIR` writes what was rebuilt, a bundle that holds the client part only.
- `nunchi-replay ingest -url http://127.0.0.1:PORT/collect B` (Go, `server/cmd/nunchi-replay`)
  sends the same envelopes to a running ingest in replay mode, in segment order, with
  `X-Nunchi-Replay: 1` and `X-Nunchi-Received-At`. A blob that a payload sent with
  `encoding: upload` follows its payload to the blob endpoint (`PUT …/blobs/<sha256>` next to
  `/collect`, or `-blobs-url`), authorised by that payload's `sid` and `nonce`.
  - `-bundles-url http://127.0.0.1:ADMIN/admin/v1/bundles` fetches the rebuilt bundle afterwards
    and compares its client part with `B`'s.
  - `-duplicates` sends each payload twice and expects the second to be acknowledged as a
    duplicate.
  - Targets must be loopback addresses unless a host is allowed explicitly
    (`-allow-host nunchi-server` for a compose service), and redirects are not followed.
  - Bundles with `origin: synthetic` are never sent, not even to Nunchi's own ingest
    ([ADR 0007](../../docs/adr/0007-environment-emulator.md)); `verify`, `check`, `compare` and
    `recompute` take them.
- `nunchi-replay compare B REBUILT` compares the client part of two bundles, each a directory or
  a tar archive such as the admin API exports, for a rebuilt bundle fetched some other way.

## Network captures

`server/internal/replay` decodes `network/*.pcapng` (and classic pcap), rebuilds each TCP flow's
client stream and hands it to capture modules through a virtual `net.Listener`: every captured TCP
segment is one read, and `RemoteAddr` is the captured client, so 4-tuple correlation works.

- `nunchi-replay flows CAPTURE` lists flows; `extract` writes one flow's stream.
- `nunchi-replay check B` verifies that `network/tls-clienthello.bin`, `h1-request.bin` and
  `h2-preface.bin` are exactly what the captured connections carried, and that the manifest's
  `occurrences` match.
- `nunchi-replay recompute -bundle B -out DIR` runs the registered capture-module adapters and
  rebuilds `derived/network.json`; `nunchi recompute` calls it for network derivations.

Capture-module adapters register with `replay.Register` once track W3's modules exist (proposal,
item 5).

## Recompute

`nunchi recompute --bundle B` checks integrity (file digests, Merkle root), then asks each derived
file's producer to rebuild it and compares bytes: the analysis package for
`derived/fingerprints.json`, `derived/anomalies.json` and `derived/adapters.json`, `nunchi-replay`
for `derived/network.json` (proposal, items 3 and 4).

- A stored file that differs from its recomputation, a producer that raises, and an `--algo`
  override that no recomputed document records fail the run (exit status 1). Running out of
  memory says nothing about the bundle and ends it with an error (exit status 2).
- Derived files are optional caches: a producer that is not available (`not-recomputed`) and a
  recomputed file the bundle does not store (`not-stored`) are reported, and fail only with
  `--strict`.
- The names and ids in `manifest.algorithms` are checked before anything runs, and
  `nunchi-replay` receives them after `--`, so a bundle cannot pass flags to it.
