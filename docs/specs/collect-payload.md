# Collect payload specification

The SDK posts one payload per page run to the ingest endpoint. Schema:
[`schemas/collect-payload.schema.json`](../../schemas/collect-payload.schema.json). Example:
[`schemas/examples/collect-payload.example.json`](../../schemas/examples/collect-payload.example.json).

## Transport

- `POST /collect`, body JSON (CBOR is planned), compressed with `CompressionStream('gzip')` when
  available. `fetch` marks a compressed body with `Content-Encoding: gzip`. `navigator.sendBeacon`
  (on `pagehide`, while the payload is unacknowledged) cannot set headers, so a beacon URL carries
  `encoding=gzip` for a compressed body and `transport=beacon`. Ingest also accepts a body that
  starts with the gzip magic number (`1f 8b`) and ignores unknown query parameters.
- `sid` is the public session id returned by `POST /session`, and `nonce` comes from the page. The
  session cookie holds a separate secret token ([server API](server-api.md#sessions)). The server
  rejects a reused nonce unless it arrives with the same `payloadId` (a retry). Client-side signing
  is not trusted on its own: values are cross-checked against server-side observations (T0) and
  CSS-only probes.
- The SDK sends `POST /session`, `/plan` and `/collect` with credentials (`fetch` with
  `credentials: 'include'`; beacons always carry them), so the session cookie also reaches an API
  on another origin of the same site. Such an API answers these endpoints for an allowlist of
  exact origins: `Access-Control-Allow-Origin` with that origin (never `*`),
  `Access-Control-Allow-Credentials: true`, `Vary: Origin` and
  `Access-Control-Expose-Headers: Retry-After`, and on preflight requests
  `Access-Control-Allow-Headers: Content-Type, Content-Encoding` (a compressed `fetch` needs
  both). The demo API's narrower header list and its JSON-only rule against CSRF
  ([cross-origin use](demo-api.md#cross-origin-use-csrf-and-csp)) do not apply to them:
  `POST /session` has no body, and a payload is proven by its nonce. A nonce that its probe
  window closed is the exception: it proves nothing alone, and its late payload needs the session
  cookie and an allowed origin, the API's own included
  ([probe parameters](dedup.md#probe-parameters)).
- Before collecting, the SDK asks `POST /plan` which signals are due
  ([duplicate-collection prevention](dedup.md)).

### Answer

Ingest answers an accepted payload with `200` and a JSON object:

| Field       | Meaning                                                                                                   |
| ----------- | --------------------------------------------------------------------------------------------------------- |
| `status`    | `stored` for a new `(sid, payloadId)`, `duplicate` for a retry or a second send of a stored payload.      |
| `payloadId` | The payload's idempotency key.                                                                            |
| `segment`   | 1-based position of the payload in the session's evidence bundle (`stored` only).                         |
| `nonce`     | The nonce for this page's next payload. A `stored` answer carries it; a `duplicate` answer only as below. |

A page sends its main run and, as follow-ups, the interaction phase (T2 signals after the first
trusted interaction), the consent phase (T3 signals after the consent UI) and any later run of
`collect()` on the page. The interaction and consent phases use `mode: delta`, the same `planId`
and `envDigest` and a new `payloadId`; a later run follows its own plan. A payload consumes its
nonce, so a follow-up uses the `nonce` of the previous answer; the SDK sends no follow-up without
one. A later run also asks for its plan with that unused nonce, as the main run does with the page
nonce: a plan request does not consume a nonce, the run's payload does.

The follow-up nonce goes only to the sender that proved an unused nonce (the `stored` answer) or
that holds the session cookie:

- A `duplicate` answer carries the nonce, the same one as the `stored` answer, only when the
  request comes with the session cookie of the payload's session. Otherwise it carries none.
- Evidence bundles hold the `sid`, the `payloadId` and the used nonce of every payload, so anyone
  holding a bundle can send a stored payload again. That resend is answered `duplicate` without a
  nonce and cannot be used to add a payload to the session.

The SDK sends a payload again with the same `payloadId` after a network error, `429` or `5xx`,
and moves a `413 session-full` payload to a new session ([limits](#limits)). When a `429` or `503`
carries `Retry-After` (in seconds), the SDK does not send the payload again before that time is
over, in a beacon or from a later page either. If it is more than 60 seconds, this page does not
send the payload again: a later page of the tab does, and a payload too large for the tab to keep
is lost. Every other refusal is final for that payload: the SDK does not send it again.
`403 unknown-nonce` is one of them. Its nonce is not open, for example because its probe window
closed: such a nonce still takes its payload only with the session cookie and from a page of an
allowed origin, and the request lacked one of the two
([probe parameters](dedup.md#probe-parameters)). The SDK does not move such a payload to a new
session: that would cut it off from its probe evidence and copy it past a cookie the visitor
cleared.

## Envelope fields for deduplication

| Field       | Meaning                                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------------------- |
| `payloadId` | Idempotency key (a lowercase UUID). Equal for every retry and duplicate send; stored once per `(sid, payloadId)`. |
| `attempt`   | Send attempt for this `payloadId`, starting at 1.                                                                 |
| `mode`      | `full`, `delta` (only the planned signals) or `heartbeat` (no signals; the visit is recorded).                    |
| `planId`    | Collection plan the payload follows; absent when no plan was obtained.                                            |
| `envDigest` | SHA-256 of the canonical environment summary sent with the plan request.                                          |

`probes` tells what became of the plan's probes when there is something to tell, and is absent
otherwise. Its one field so far, `cssCutOff`, is the catalog version of CSS probes whose loads the
SDK cut off at its time limit. Ingest records it as a `cutoff` load of that version under the
payload's nonce, as the cut-off URL would be ([probe parameters](dedup.md#probe-parameters)), and
ignores a version that the server does not serve.

## Signal results

Each element of `signals` mirrors one collector run:

| Field                                 | Meaning                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `id`, `v`                             | Registry id and the collector version that produced the record.                                  |
| `ctx`                                 | Execution context: `window`, `worker`, `sharedworker`, `serviceworker` or `iframe`.              |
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

A skip outside the window names its execution context in `ctx` (absent means `window`), so a
worker's `context` or `unsupported` skip never contradicts the window's result for the same id.

## Number and binary encoding

- Finite numbers are encoded with the shortest round-trip representation (ECMAScript
  `Number#toString`, which `JSON.stringify` uses); they parse back to the identical IEEE-754 value.
- Large numeric arrays (audio samples, pixel data, frequency data, event streams) travel as blobs
  (`application/vnd.nunchi.pcm-f32le`, `application/vnd.nunchi.rgba8`,
  `application/vnd.nunchi.f32le`, `application/vnd.nunchi.events-f64le`, `image/png`, …)
  identified by SHA-256 ([lossless formats](evidence-bundle.md#lossless-formats)). A blob's `ref`
  equals its `sha256`, so the same artifact referenced by several signals or payloads is one blob,
  and stored records resolve their blobs from the bundle alone.
- Small values JSON cannot carry are written as tagged objects (schema: `$defs/jsTagged`):
  `{"$js": "number", "v": "NaN" | "Infinity" | "-Infinity" | "-0"}`, `{"$js": "undefined"}`,
  `{"$js": "<TypedArrayName>", "v": [numbers]}` (special elements as those strings),
  `{"$js": "object", "v": "<constructor>"}` for host objects and
  `{"$js": "string", "v": [UTF-16 code units]}` for a string that is not well-formed (it holds an
  unpaired surrogate). A raw object never uses `$js` as a member name otherwise. `JSON.stringify`
  would turn `-0` into `0`, `NaN` into `null` and typed arrays into index objects. Collectors
  write no BigInt values.
- Request bodies of `/collect` and `/plan` are I-JSON (RFC 7493): valid UTF-8, in which no string
  or member name holds an unpaired surrogate. Ingest answers `400` otherwise, because such text
  has no canonical form in the evidence bundle
  ([canonical JSON](evidence-bundle.md#canonical-json)). `String.prototype.isWellFormed` decides
  (with a pattern test for unpaired surrogates where it is missing). Raw values keep such strings
  in the lossless `{"$js": "string"}` form; envelope strings (error texts, page fields) and member
  names, whose types are plain strings, have each unpaired surrogate replaced with U+FFFD.
  One rule of I-JSON is not enforced: a body in which an object repeats a member name is accepted,
  and the last one counts, also in what is stored.
- An unsupported property (`undefined`) is `null` in raw values; a member that a browser API omits
  (a hint missing from `getHighEntropyValues`) is omitted from the raw object too.
- Small blobs may be inlined as base64 (`encoding: base64`); larger ones are uploaded separately
  (`encoding: upload`).

## Limits

Ingest rejects requests above these limits with `413` (`PAYLOAD_LIMITS` in `@nunchi/sdk`):

| Limit                              | Value         |
| ---------------------------------- | ------------- |
| Compressed request body            | 4 MiB         |
| Decompressed request body          | 16 MiB        |
| JSON values in the body            | 400000        |
| Payloads stored for one session    | 64            |
| Their bodies together              | 16 MiB        |
| `signals`, `skipped`               | 512 each      |
| `blobs`                            | 128           |
| `rawRuns` per signal               | 16            |
| Inline blob (`encoding: base64`)   | 4 MiB decoded |
| Uploaded blob (`encoding: upload`) | 16 MiB        |
| Any other string                   | 256 bytes     |

The JSON values of a body are counted as the `{`, `[` and `,` outside its strings, while it is
decompressed: a body with more is refused with `413` before it is parsed. They bound the memory
that parsing takes, as a few KiB of gzip can hold millions. A full run of the SDK has about
21,000; with the 14,805 speech voices that a Linux Firefox was seen with, about 110,000.

The last row is every string (in UTF-8) but what the browser measured (`raw`, `rawRuns` and `err`),
the address of the `page`, and the `data` of blobs: ids, versions, media types and permissions are
copied into the records of the session and its manifest.

A payload that would take its session past either session limit is answered with `413`
`session-full`, and no retry in that session can succeed. Uploaded blobs do not count toward
these limits.

A session is one visit. When its hour is over, a session the visitor contributed counts as full:
payloads and blob uploads that name it are answered `413 session-full` too. A session that was not
contributed is deleted then ([retention](demo-api.md#retention)).

After `session-full` the SDK asks `POST /session` for the page's session; the server starts a new
session when the cookie's session is full. The answer names in `replaced` the full sessions the
session replaced, empty when none. The SDK sends the payload again once, with the new `sid` and
`nonce`, only when the payload's session is in `replaced` and the payload was collected less than
an hour ago (the visit retention); otherwise it drops the payload. A deletion clears the cookies
but not the tab's `sessionStorage`, and the session started after it replaced nothing, so nothing
collected before the deletion is stored again; a resumed session still names what it replaced, so
a later page of the tab moves a kept payload. The copy's `payloadId` derives from the original's (a
UUIDv7 with the original's time and the other bits from SHA-256 of
`nunchi:moved:<original payloadId>`), so a payload that two tabs move is stored once. The page's
later payloads go to the new session. A `413` without that code means the request itself is too
large; it is not sent again.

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
