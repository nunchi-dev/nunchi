# Replay

Feeds stored evidence back through the pipeline without a live client (plan §6.7, §10.4).

## Client payloads

Every accepted payload envelope is stored as `client/payloads/<payloadId>.json`, one per segment
(proposal, item 1), so multi-segment bundles (`full`, then `delta` and `heartbeat`) replay segment
by segment. A `payloadId` is a lowercase UUID; the tools refuse any other spelling.

- `nunchi replay --bundle B` (Python, [`../python`](../python)) re-ingests the envelopes with the
  reference assembler, keeping each segment's `receivedAt`, and compares the rebuilt bundle with
  the stored one. A conforming bundle comes back byte for byte: same manifest, same Merkle root.
- `nunchi-replay ingest -url http://127.0.0.1:PORT/collect B` (Go, `server/cmd/nunchi-replay`)
  sends the same envelopes to a running ingest, in segment order, with `X-Nunchi-Replay: 1` and
  `X-Nunchi-Received-At`; with `-duplicates` it sends each one twice and expects the second to be
  acknowledged as a duplicate. Targets must be loopback addresses unless a host is allowed
  explicitly (`-allow-host nunchi-server` for a compose service).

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
`derived/fingerprints.json` and `derived/anomalies.json`, `nunchi-replay` for
`derived/network.json` (proposal, items 3 and 4). Producers that are not available yet are
reported; `--strict` turns their files into failures.
