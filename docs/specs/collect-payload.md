# Collect payload specification

The SDK posts one payload per page run to the ingest endpoint. Schema:
[`schemas/collect-payload.schema.json`](../../schemas/collect-payload.schema.json). Example:
[`schemas/examples/collect-payload.example.json`](../../schemas/examples/collect-payload.example.json).

## Transport

- `POST /collect`, body JSON (CBOR is planned), compressed with `CompressionStream('gzip')` when
  available; `navigator.sendBeacon` on `pagehide`.
- `sid` comes from the server-issued session cookie and `nonce` from the page. The server rejects
  a reused nonce unless it arrives with the same `payloadId` (a retry). Client-side signing is not
  trusted on its own: values are cross-checked against server-side observations (T0) and CSS-only
  probes.
- Before collecting, the SDK asks `POST /plan` which signals are due
  ([duplicate-collection prevention](dedup.md)).

## Envelope fields for deduplication

| Field       | Meaning                                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------------------- |
| `payloadId` | Idempotency key (UUID). Identical for every retry and duplicate send; ingest stores each `(sid, payloadId)` once. |
| `attempt`   | Send attempt for this `payloadId`, starting at 1.                                                                 |
| `mode`      | `full`, `delta` (only the planned signals) or `heartbeat` (no signals; the visit is recorded).                    |
| `planId`    | Collection plan the payload follows; absent when no plan was obtained.                                            |
| `envDigest` | SHA-256 of the canonical environment summary sent with the plan request.                                          |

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
| `blobRefs`                            | SHA-256 content addresses of binary artifacts; each is the `ref` of an entry in `blobs`.         |

Collectors that did not run are listed in `skipped` with a reason, so the absence of a signal is
never ambiguous:

| Reason                                                        | Meaning                                                                |
| ------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `consent`                                                     | The signal's tier is above the consented tier.                         |
| `context`                                                     | The collector does not run in this execution context.                  |
| `secure-context`, `cross-origin-isolation`, `user-activation` | A declared requirement is not met.                                     |
| `permission`                                                  | A required permission was not granted through the consent UI.          |
| `unsupported`                                                 | The collector's feature test failed: the browser lacks the API.        |
| `plan`                                                        | The collection plan did not ask for it. Usually omitted to save space. |

## Number and binary encoding

- Finite numbers are encoded with the shortest round-trip representation (ECMAScript
  `Number#toString`, which `JSON.stringify` uses); they parse back to the identical IEEE-754 value.
- Non-finite numbers and large numeric arrays (audio samples, pixel data) are never put in JSON:
  they travel as blobs (`application/vnd.nunchi.pcm-f32le`, `application/vnd.nunchi.rgba8`,
  `image/png`, …) identified by SHA-256. A blob's `ref` equals its `sha256`, so the same artifact
  referenced by several signals or payloads is one blob, and stored records resolve their blobs
  from the bundle alone.
- Small blobs may be inlined as base64 (`encoding: base64`); larger ones are uploaded separately
  (`encoding: upload`).

## Limits

Ingest rejects requests above these limits with `413` (`PAYLOAD_LIMITS` in `@nunchi/sdk`):

| Limit                              | Value         |
| ---------------------------------- | ------------- |
| Compressed request body            | 4 MiB         |
| Decompressed request body          | 16 MiB        |
| `signals`, `skipped`               | 512 each      |
| `blobs`                            | 128           |
| `rawRuns` per signal               | 16            |
| Inline blob (`encoding: base64`)   | 4 MiB decoded |
| Uploaded blob (`encoding: upload`) | 16 MiB        |

A payload nests arrays and objects at most **64** levels deep (`[]` is one level; a scalar at the
top is zero). Ingest answers a deeper payload with `400` before it stores anything, like any other
invalid payload. The limit keeps every stored payload readable by all three JSON stacks (Go's
decoder accepts 10,000 levels, Python's parser stops near 1,000); the raw values of the registered
signals nest far less.

## Versioning

`payloadVersion` is bumped for incompatible envelope changes. Per-signal raw shapes are versioned
by the registry (`v`). Until 1.0 the version-1 envelope may still gain required fields; the
deduplication fields were added this way.
