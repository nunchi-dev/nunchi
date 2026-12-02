# W5 (analysis) contract proposals

Track W5 needs the following contract changes. Each item names the files to change, the change,
the reason and the tracks it affects. Until they land, `nunchi_analysis` reads the proposed files
when they exist and degrades gracefully when they do not.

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

## 4. Blob references in stored records

- **Files**: `docs/specs/evidence-bundle.md`.
- **Change**: in `client/signals.jsonl`, `blobRefs` hold the blob's SHA-256 (its content address
  in `client/blobs/<sha256>.<ext>`) instead of the payload-local ref (`b0`), or the payload's
  `blobs` table is stored next to the records.
- **Why**: derivations over binary artifacts (`pcmSha256`, `variantHashes`) must resolve a record's
  blobs from the bundle alone.
- **Affects**: W3 (ingest), W5, W6.

## CI

No change needed: the `python` job already runs `ruff` and `pytest` for `analysis/**`.
