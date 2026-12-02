# Collect payload specification

The SDK posts one payload per page run to the ingest endpoint. Schema:
[`schemas/collect-payload.schema.json`](../../schemas/collect-payload.schema.json). Example:
[`schemas/examples/collect-payload.example.json`](../../schemas/examples/collect-payload.example.json).

## Transport

- `POST /collect`, body JSON (CBOR is planned), compressed with `CompressionStream('gzip')` when
  available; `navigator.sendBeacon` on `pagehide`.
- `sid` comes from the server-issued session cookie and `nonce` from the page. The server rejects
  reused nonces. Client-side signing is not trusted on its own: values are cross-checked against
  server-side observations (T0) and CSS-only probes.

## Signal results

Each element of `signals` mirrors one collector run:

| Field                                 | Meaning                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `id`, `v`                             | Registry id and the collector version that produced the record.                                  |
| `ctx`                                 | Execution context: `window`, `worker`, `serviceworker` or `iframe`.                              |
| `ok`, `err`                           | Outcome. `err` is `null` on success, otherwise the error `name` and `message` exactly as thrown. |
| `ms`, `timedOut`                      | Duration (all runs) and whether the per-run timeout fired.                                       |
| `raw`                                 | Raw value of the first run, exactly as observed. Absent properties are `null`.                   |
| `runs`, `stableAcrossRuns`, `rawRuns` | Repeat bookkeeping. `rawRuns` keeps every run when the runs disagreed (noise evidence).          |
| `blobRefs`                            | References into `blobs` for binary artifacts.                                                    |

Collectors skipped because of consent, context or missing requirements are listed in `skipped`
with a reason. The absence of a signal is therefore never ambiguous.

## Number and binary encoding

- Finite numbers are encoded with the shortest round-trip representation (ECMAScript
  `Number#toString`, which `JSON.stringify` uses); they parse back to the identical IEEE-754 value.
- Non-finite numbers and large numeric arrays (audio samples, pixel data) are never put in JSON:
  they travel as blobs (`application/vnd.nunchi.pcm-f32le`, `application/vnd.nunchi.rgba8`,
  `image/png`, …) identified by SHA-256.
- Small blobs may be inlined as base64 (`encoding: base64`); larger ones are uploaded separately
  (`encoding: upload`).

## Versioning

`payloadVersion` is bumped for incompatible envelope changes. Per-signal raw shapes are versioned
by the registry (`v`).
