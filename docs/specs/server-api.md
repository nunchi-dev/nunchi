# Capture server API specification

The capture server (`nunchi-server`) serves three APIs:

| API        | Paths                                                                  | Listener                         | Callers                              |
| ---------- | ---------------------------------------------------------------------- | -------------------------------- | ------------------------------------ |
| Collection | `/session`, `/plan`, `/collect`, `/blobs/{sha256}`, `/conn`            | public (TLS; cleartext for labs) | the SDK                              |
| Demo       | `/v1/report`, `/v1/report/contribution`, `/v1/revisit-tests`           | public                           | the demo page, with credentials      |
| Admin      | `/admin/v1/*`, and the operator endpoints `/v1/stats`, `/v1/anomalies` | admin, off by default            | the analysis worker and the operator |

The collection endpoints carry no version. The demo API is versioned in its paths (`/v1/`) and
specified in [demo-api.md](demo-api.md) until that file moves here. Every answer is JSON, and every
error is a problem document ([Errors](#errors)).

## Collection API

| Endpoint              | Request                                                                                                                                                       | Answers                                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /session`       | No body. The session cookie when the page already has a session.                                                                                              | `200 {sid, nonce, nonceExpiresAt, registryVersion}` with the session cookie ([Sessions](#sessions)); `429`.                                                                           |
| `POST /plan`          | Plan request (`schemas/plan-request.schema.json`, at most 64 KiB, gzip allowed).                                                                              | `200` collection plan; when rate-limited, `200` with `mode: none` and `reason: rate-limited`; `400`; `403 unknown-nonce`; `409 nonce-reused`; `413`.                                  |
| `POST /collect`       | Collect payload ([collect payload](collect-payload.md)); gzip with `Content-Encoding: gzip`, or detected by its magic bytes, as `sendBeacon` sets no headers. | `200 {status: "stored", payloadId, segment, nonce}`; `200 {status: "duplicate", payloadId, nonce?}`; `400`; `403 unknown-nonce`; `409 nonce-reused`; `413`; `429` with `Retry-After`. |
| `PUT /blobs/{sha256}` | The raw bytes of a blob sent with `encoding: upload`, at most 16 MiB, and a [session proof](#blob-uploads).                                                   | `201 {status: "stored", sha256}`; `200 {status: "exists", sha256}`; `400 digest-mismatch`; `403 no-session`; `413`; `429`.                                                            |
| `GET /conn`           | None.                                                                                                                                                         | `200`: the decoded captures and fingerprints of the requesting connection. A lab view.                                                                                                |

- **Text.** Bodies must be I-JSON: valid UTF-8, and no unpaired surrogate escape such as `\ud800`.
  Otherwise the answer is `400`. The SDK sends a string that is not well-formed as a tagged value
  (`{"$js": "string", "v": [UTF-16 code units]}`), never as a lone surrogate.
- **Digests.** `envDigest` is recomputed from `env`, and a mismatch is `400`.
- **Blob references.** `blobs[].ref` must equal `blobs[].sha256` (`400 invalid-blob` otherwise).
  Inline blobs must match their declared digest and size.
- **Sizes.** Payload limits answer `413` before schema validation, so an oversized array is `413`,
  not `400`. Compressed bodies may have at most 4 MiB; inflated bodies at most 16 MiB.
- **Rates.** Per-session limits follow [deduplication](dedup.md). Per-prefix limits (IPv4 `/24`,
  IPv6 `/48`) are 600 sessions, 1,200 plans and 2,400 payloads a minute by default.
- **Duplicates.** Each `(sid, payloadId)` is stored once; a repeated send answers `200 duplicate`.
- **Follow-up nonce.** A stored payload's answer carries `nonce`: a fresh nonce issued to the
  session for the page's next payload. A repeated send of that payload gets the same nonce, but only
  from the cookie holder ([Nonces](#nonces)).

## Security

### Sessions

- A session has a public id, `sid` (`s_…`), and a secret 256-bit token.
  - The public id travels in payloads, bundles and reports, and `POST /session` returns it.
  - Only the `nunchi_sid` cookie holds the token. The token never appears in a response body, a
    log or a bundle.
- The server stores only the SHA-256 of a token, so a copy of its store reveals no live
  credential. A token is looked up by that digest, so no secret is compared.
- The cookie is `HttpOnly` with `Path=/`.
  - `Secure` is set on TLS responses, when the deployment requires it, and always with
    `SameSite=None`.
  - `SameSite` is `Lax` by default. A deployment whose API is on another site than its pages uses
    `None`, which browsers that block third-party cookies do not send.
- The demo API finds a session by the cookie token alone and never takes a session id from the
  request. The collection API takes the public `sid` together with a nonce, which is the proof.

### Nonces

- The server issues nonces only to a session's cookie holder: in `POST /session`, and as the
  follow-up nonce of a payload that the holder of an unused nonce sent.
- A live plan or payload must carry a nonce issued to its `sid` (`403 unknown-nonce` otherwise).
  This check cannot be turned off; only [replay mode](#replay-mode) accepts stored nonces.
- A payload consumes its nonce. The nonce may be used again only by a retry with the same
  `payloadId`, which answers `duplicate`; with any other `payloadId` the answer is
  `409 nonce-reused`.
- Bundles contain the nonces their payloads used. Such a nonce cannot add evidence: it is consumed.
  - Resending a stored payload from a bundle answers `duplicate` without the follow-up nonce, which
    is given only to the cookie holder.
  - The chain of nonces therefore always starts at the cookie holder.

### Blob uploads

`PUT /blobs/{sha256}` accepts the session cookie, or, where the cookie cannot be sent, `Nunchi-Sid`
with a `Nunchi-Nonce` issued to or used by that session. The public id alone authenticates nothing.
Uploaded blobs that no accepted payload references are deleted after a grace period
([Retention](#retention-and-deletion)).

### Visitor cookie

`nunchi_vid` holds a long-lived first-party visitor id (`v_…`).

- The server issues it only to visitors who opt in to the research dataset
  (`PUT /v1/report/contribution` with `contribute: true`). It lives no longer than the
  contribution's retention (30 days).
- Opting out or deleting removes it.
- A request that carries it gives the session a `storage.persistence-audit` server record with
  `firstPartyId`. Without it, the record is absent.

### Cross-origin requests

- The collection and demo APIs answer credentialed requests from an allowlist of exact origins
  (`Access-Control-Allow-Origin` with that origin, never `*`), with `Vary: Origin`.
- The demo API also requires an allowed `Origin` and `Content-Type: application/json` on `PUT`,
  `POST` and `DELETE`.
- The admin listener answers no cross-origin requests.

### Replay mode

`nunchi-server -replay` serves the replay harness and refuses to start unless every listener is on a
loopback address.

- A request with `X-Nunchi-Replay: 1` from a loopback client is accepted with its stored `sid` and
  `nonce`.
- `X-Nunchi-Received-At` (RFC 3339) becomes the segment's `receivedAt` and, for a new session, the
  bundle's `createdAt`, so a replay rebuilds a bundle byte for byte.
- Without replay mode the header is answered with `403`.

## Admin API

The analysis worker and the operator use a separate listener, which is off by default:

- On a loopback address it needs no further authentication; a deployment puts its single sign-on
  in front of it.
- On any other address the server refuses to start unless it has TLS and client authentication:
  mutual TLS, or a bearer token. The token is compared in constant time and comes from a file or
  the environment, never from the repository.
- The public listener never serves these routes.

| Method and path                                                 | Answer                                                                                                                                                            |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/analysis/pending?limit=&wait=`                   | `200 {items: [{sid, manifest, inputs, sealedAt}]}`, oldest seal first. `limit` is 1 to 1000 (default 100). `wait` (0 to 30 s) long-polls while the list is empty. |
| `GET /admin/v1/bundles/{sid}`                                   | `200`: the bundle as a deterministic tar, with headers `Nunchi-Manifest` (manifest digest) and `Nunchi-Analysis-Inputs`; `404`.                                   |
| `PUT /admin/v1/bundles/{sid}/derived?basedOn=<manifest digest>` | `multipart/form-data`, one part per file named by its path (below). `200 {manifest}`, `400`, `404`, `409` (the bundle changed: export again), `413`, `422`.       |
| `GET /admin/v1/bundles?after=&limit=&wait=`                     | The bundle feed: `200 {items: [{seq, sid, type, manifest, contributes, at}], next}`; `400` for a malformed cursor, `410` for an expired one.                      |
| `PUT /admin/v1/stats`                                           | A report-statistics document (`schemas/report-stats.schema.json`): `204`; `400`.                                                                                  |
| `GET /v1/stats`, `GET /v1/anomalies`                            | The operator endpoints of [demo-api.md](demo-api.md), served here only.                                                                                           |

### Pending analysis

- A session's _analysis inputs_ are the files the worker reads (every `client/` file,
  `network/signals.jsonl`, `derived/network.json`) and the manifest `segments`.
- Their digest is the SHA-256 of the canonical JSON `{"files": [[path, sha256], ...], "segments":
  [...]}`, with files sorted by path.
- A session is pending while its bundle has no analysis of its current inputs. Sealing the worker's
  documents changes neither, so it never puts the session back on the list.

### Uploading analysis

Sealed parts, stored byte for byte with role `derived-cache`:

- `derived/fingerprints.json` (required);
- `derived/anomalies.json`;
- `derived/adapters.json`, the client and model adapter entries.

Each sealed part must:

- be canonical JSON followed by one line feed;
- carry the bundle's `sessionId`;
- name the same `suite` as the other parts.

The manifest `algorithms` becomes the union of `derived/network.json`'s, the parts', and
`{suite}`. A key that maps to two ids is `422`.

Unsealed parts, kept in the server's index only:

- `index/uniqueness.json`: the report's `uniqueness` object, or `null`;
- `index/anomalies.json`: this session's anomaly items (report-stats `$defs/anomaly`).

These depend on the dataset, so they are never sealed
([evidence bundle](evidence-bundle.md)).

New evidence (a payload, blob or connection) retires the analysis:

- the next seal leaves its parts out, and the session is pending again;
- the demo report keeps showing the retired layers until the next analysis.

### Bundle feed

- Each seal appends `type: "sealed"` with the new `manifest`.
- A change of the research contribution appends `type: "contribution"`.
- A deletion appends `type: "deleted"` with `manifest: null`, a tombstone.
- `contributes` is the session's opt-in at that moment. `seq` increases strictly, and `next` is an
  opaque cursor to pass as `after`.
- Items are kept for 32 days; an older cursor gets `410`, and the worker then rebuilds its index
  from the start.

### Statistics and anomalies

- Version 1 serves precomputed statistics only. After each UTC day closes, the worker uploads the
  latest complete 30-day window for each fingerprint, at `minCount` 10.
- The server keeps each document by window, fingerprint and `minCount`. It answers `GET /v1/stats`
  only for a stored key: by default the newest window for `browserFP`. Anything else is `400`.
- `GET /v1/anomalies` filters, sorts and pages the stored anomaly items, with no rule logic on the
  server. By default it lists only sessions whose visitor opted in to the dataset. A deployment that
  asks for consent on its own site may list every session it still keeps.

## Retention and deletion

- **Retention.** A visit's data is kept for one hour by default, long enough for the report and a
  re-visit test. Once the visitor opts in, it is kept for 30 days. Opting out brings it back to
  the visit's hour, or ends it at once when that hour is over. Lab and synthetic data are kept for
  30 days. All of these are deployment settings.
- **Deletion.** When the retention ends, or on `DELETE /v1/report`, the server deletes at once
  everything it keeps about the session:
  - the session, its token and its nonces;
  - payload claims, plans and probe observations;
  - the analysis and any re-visit test;
  - the bundle pointer and the index entry;
  - connections that no other session uses;
  - the session's entries in its browser's collection state, so a later plan does not skip signals
    whose evidence is gone.

  Each deletion appends a `deleted` item to the bundle feed.
- **Blob collection.** Blobs are content-addressed and shared between bundles. A collection keeps
  the files of every live bundle and of its analysis. It deletes the other blobs once they were
  last stored more than a grace period ago (one hour by default). Storing existing content again
  refreshes its time, so a blob a new bundle reuses survives.

## Values without a source yet

Some report values need curated reference tables, which are planned after milestone M1:

| Value                                        | Until then                                                                  |
| -------------------------------------------- | --------------------------------------------------------------------------- |
| `network.tls.family`, `network.http2.family` | `null`                                                                      |
| `network.tcp.p0f`                            | `null`. The licence of a signature database is checked before one is used.  |
| `network.tcp.osGuess`                        | From the initial TTL: `windows` for 128, `other` for 255, `unknown` for 64. |
| `browser.audio.cpuClass`                     | `unknown`                                                                   |

## Errors

Every API answers errors as problem details (RFC 9457, `application/problem+json`) with `type`
(`about:blank`), `title`, `status` and `detail`. They also carry `code`, a stable lowercase id such
as `nonce-reused` or `bundle-changed` that clients may key on; `detail` is for people. A `429`
carries `Retry-After` in seconds.
