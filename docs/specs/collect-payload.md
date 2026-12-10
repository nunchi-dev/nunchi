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
| `payloadId` | Idempotency key (a lowercase UUID). Equal for every retry and duplicate send; stored once per `(sid, payloadId)`. |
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
- Bodies of `POST /collect` and `POST /plan` are I-JSON (RFC 7493): valid UTF-8 with no unpaired
  surrogates in strings or member names. Ingest answers other bodies with `400`, because they have
  no canonical form in the evidence bundle ([canonical JSON](evidence-bundle.md#canonical-json)).
  A collector that reads arbitrary strings must not report lone surrogates as they are.

## Limits

Ingest rejects requests above these limits with `413` (`PAYLOAD_LIMITS` in `@nunchi/sdk`):

| Limit                              | Value         |
| ---------------------------------- | ------------- |
| Compressed request body            | 4 MiB         |
| Decompressed request body          | 16 MiB        |
| Payloads stored for one session    | 64            |
| Their bodies together              | 16 MiB        |
| `signals`, `skipped`               | 512 each      |
| `blobs`                            | 128           |
| `rawRuns` per signal               | 16            |
| Inline blob (`encoding: base64`)   | 4 MiB decoded |
| Uploaded blob (`encoding: upload`) | 16 MiB        |

A payload that would take its session past either session limit is answered with `413`
`session-full`. Uploaded blobs do not count toward them.

The byte limits count a payload's body at the larger of its decompressed size and the size of its
canonical form ([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)), which is what ingest stores.
The SDK writes numbers in their shortest form, so for its payloads the two sizes are equal. A
payload that spells a number as `1e20` is counted with the 21 digits it is stored with. So the
client files of a bundle stay within the
[bundle file limits](evidence-bundle.md#limits-on-bundle-files).

A payload nests arrays and objects at most **56** levels deep (`[]` is one level; a scalar at the
top is zero). Ingest answers a deeper payload with `400` before it stores anything, like any other
invalid payload. Bundle files may nest 64 levels, so documents that embed a raw value, such as the
derived files and the visitor report, have 8 levels to spare: up to 7 to wrap the value and one for
the digest form that replaces a large one
([bundle file limits](evidence-bundle.md#limits-on-bundle-files)). The raw values of the
registered signals nest far less. At 64 levels every file stays readable by all three JSON stacks:
Go's decoder accepts 10,000 levels and Python's parser stops near 1,000.

## Versioning

`payloadVersion` is bumped for incompatible envelope changes. Per-signal raw shapes are versioned
by the registry (`v`). Until 1.0 the version-1 envelope may still gain required fields; the
deduplication fields were added this way.
