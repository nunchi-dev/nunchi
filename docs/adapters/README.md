# Service fingerprint adapters

Adapters turn the raw evidence Nunchi stores into the values that specific libraries, vendors and
standards compute (plan §5.8). They run on the server over stored evidence, so a corrected
adapter can be re-run on old sessions. Code: [`analysis/src/nunchi_analysis/adapters/`](../../analysis/src/nunchi_analysis/adapters).

## Interface

```python
adapter.id          # "fingerprintjs-v5"
adapter.target      # service, pinned version, license, source
adapter.fidelity    # A, B or C
adapter.requires    # (Requirement(signal, fields, when), ...)
adapter.compute(evidence) -> AdapterResult(value, components, missing, notes)
```

- `evidence` is a `RawEvidence`: one session's signal records (SDK and server-side), skip reasons
  and blobs by SHA-256. Build it with `RawEvidence.from_payload(payload, blobs, server)` or
  `RawEvidence.from_directory(path)`.
- When a required input is absent, `value` is `None` and `missing` lists every gap as
  `Missing(signal, reason, field, component)`. Reasons: `not-collected`, `skipped:<reason>` (the
  SDK's skip reason, e.g. `skipped:consent`), `failed:<ErrorName>`, `field-missing`,
  `variant-missing`, `blob-missing`. Components whose inputs exist are still computed.
- A feature the browser lacks is a value, not a gap: when the SDK reports `skipped:unsupported`,
  adapters return the library's own fallback (FingerprintJS `audio: -2`, ThumbmarkJS
  `speech: {supported: false, ...}`).
- `python -m nunchi_analysis.adapters compute <dir>` runs every adapter on a directory holding
  `payload.json`, `blobs/` and optionally `server.json`.

## Adapters

| Id | Target | Grade | License of the target | Notes |
| --- | --- | --- | --- | --- |
| `fingerprintjs-v5` | FingerprintJS 5.3.0 `visitorId` | A | MIT | [details](fingerprintjs.md) |
| `thumbmarkjs-v1` | ThumbmarkJS 1.13.0 `thumbmark` | A | MIT | [details](thumbmarkjs.md) |
| `clientjs-v0.2` | ClientJS 0.2.1 `getFingerprint()` | A | Apache-2.0 | [details](clientjs.md) |
| `fingerprint-pro-model-ccs26` | Fingerprint Pro measurement set (82) | B | — | [details](vendor-models.md) |
| `signifyd-model-ccs26` | Signifyd measurement set (82) | B | — | [details](vendor-models.md) |
| `akamai-model-ccs26` | Akamai Bot Manager measurement set (16) | B | — | [details](vendor-models.md) |
| `human-security-model-www26` | HUMAN Security attributes (27) | B | — | [details](vendor-models.md) |
| `sift-science-model-www26` | Sift Science attributes (31) | B | — | [details](vendor-models.md) |
| `fingerprint-pro-matching-www26` | Fingerprint Pro matching behaviour | C | — | [details](fingerprint-pro-matching.md) |
| — | CreepJS | A (deferred) | MIT | [gap analysis](creepjs.md) |

Network fingerprints (JA3, JA3N, JA4, Akamai HTTP/2, PeetPrint, p0f) are computed by the capture
server (track W3), in Go, so that capture and recomputation share one implementation.

## Fidelity grades

| Grade | Meaning | Verification |
| --- | --- | --- |
| A, exact | The published algorithm, reproduced from raw evidence | Bit-for-bit equality with the real library run in pinned browsers ([golden vectors](../../analysis/tests/adapters/golden/README.md)) |
| B, measurement-set model | SHA-256 over the measurements research attributes to a vendor; every result carries `upper-bound model, not a real vendor ID` | Every published measurement is mapped or explicitly omitted (tested) |
| C, matching-policy model | The observed matching policy of a vendor | WWW '26 Table 3 as regression tests |
| D, excluded | Real vendor visitor IDs, payload decryption, reverse engineering of obfuscated scripts | Not built |

FingerprintJS v4 (BSL 1.1) was not opened or consulted: only v5 (MIT) is referenced.

## Reverse index

Every adapter declares the registry signals and raw fields it reads. The signal → adapter index is
generated from those declarations into
[`requires.json`](../../analysis/src/nunchi_analysis/adapters/requires.json)
(`python -m nunchi_analysis.adapters requires --write`); a test fails when it is stale, and
another proves each fidelity-A adapter reads nothing it does not declare. The registry code
generator can attach it as `usedBy` ([proposal](../proposals/W9-contract.md#3-reverse-index-registry-usedby)).

## Raw shapes

The fields the adapters read are proposed in [W9-contract.md](../proposals/W9-contract.md). Until
the SDK collectors ship them, the golden vectors come from a reference collector that implements
the proposal ([`collect.js`](../../analysis/tests/adapters/golden/collect.js)).

## Scope

Adapters compute values; they never feed values back into a browser or present them to a site
([ADR 0004](../adr/0004-scope-guard.md)). The B and C models describe what public research
observed; they do not predict, decode or impersonate any vendor's identifiers.

## Third-party code

The adapters port algorithms and data from the target libraries. Their license texts are in
[THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md); the NOTICE entry is proposed in
[W9-contract.md §4](../proposals/W9-contract.md#4-notice).
