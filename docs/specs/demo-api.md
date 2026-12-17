# Demo API specification

The capture server (track W3) serves two read APIs next to its collection endpoints: public
endpoints for the demo page (`packages/demo`), which show visitors their own session, and operator
endpoints for the research dashboard (`packages/report-ui`). Bodies are JSON in UTF-8. Schemas:
[`schemas/visitor-report.schema.json`](../../schemas/visitor-report.schema.json) (field meanings in
the [visitor report](visitor-report.md)) and
[`schemas/report-stats.schema.json`](../../schemas/report-stats.schema.json).

## Sessions and authentication

- The demo, or the SDK, first calls `POST /session`, which opens the session and sets the
  `nunchi_sid` cookie (`Secure`, `HttpOnly`, `SameSite=Lax`). The cookie holds a 256-bit secret
  token, separate from the public session id (`sid`, `s_…`) that payloads, bundles and reports
  carry; the token never appears in a response body or a bundle. The collection endpoints
  (`/session`, `/plan`, `/collect`, `/blobs`) carry no version; only the demo API is under `/v1`.
- `/v1/*` endpoints find the session by the cookie token only, and the demo sends every request
  with credentials.
- The demo sends the browser's values only once a report has answered for its session: a browser that
  keeps no session cookie sends nothing that its visitor could neither see nor delete.
- Opting in to the research dataset sets a second cookie, `nunchi_vid` (`Secure`, `HttpOnly`,
  `SameSite=Lax`). It lives as long as the contribution, 30 days, and each opt-in renews it.
  - It lets the dataset count a browser once, and it is the visitor's handle on what they
    contributed. The session cookie may expire long before a contribution does, and a later visit
    is a new session, so the visitor cookie is what reaches an earlier contribution.
  - Withdrawing and deleting act on the session of `nunchi_sid` and on every session that was
    contributed under the request's `nunchi_vid` ([contribution](#put-v1reportcontribution),
    [deletion](#delete-v1report)). The storage state lists those sessions as
    `earlierContributions`.
  - Its value is a secret, like the session token: it appears in no response body, log or bundle.
    The visitor id that bundles and reports carry (`firstPartyId`) is not that value and cannot be
    used in its place, so an id read from a bundle or a report withdraws and deletes nothing.
- A public endpoint never takes a session or visitor id in its path, query or body, and never
  returns another visitor's data. `testId` only selects which saved fingerprint a re-visit test
  compares with; it grants no access to the session that saved it.
- Operator endpoints are not public. They require operator authentication that the deployment
  provides (for example a reverse proxy with single sign-on or mutual TLS), and they are not
  reachable with a visitor's `nunchi_sid` cookie alone.

## Retention

A visit's data (its evidence bundle and report) is kept for at most one hour, long enough to build
the report and run a re-visit test, and then deleted; the storage state's `retainUntil` says when.
Opting in to the research dataset keeps it for 30 days. The visitor cookie (`nunchi_vid`) is set
only for visitors who opt in.

A contribution outlives its session cookie, so the visitor cookie is what lets the visitor withdraw
or delete it later. A visitor who clears the site's cookies can no longer reach an earlier
contribution through this API; it is deleted when its 30 days end. The demo says both before the
visitor opts in.

## Public endpoints

| Method and path                         | Body                   | Success                                                | Errors                     |
| --------------------------------------- | ---------------------- | ------------------------------------------------------ | -------------------------- |
| `GET /v1/report`                        | —                      | `200` visitor report, partial while layers are pending | `404`, `429`               |
| `PUT /v1/report/contribution`           | `{"contribute": bool}` | `200` storage state                                    | `400`, `404`, `415`, `429` |
| `DELETE /v1/report`                     | —                      | `200` storage state with nothing stored                | `415`, `429`               |
| `POST /v1/revisit-tests`                | `{}`                   | `201` re-visit test                                    | `404`, `409`, `415`, `429` |
| `GET /v1/revisit-tests/{testId}/result` | —                      | `200` re-visit result                                  | `404`, `409`, `410`, `429` |

### `GET /v1/report`

Answers the session's [visitor report](visitor-report.md). Layers that are still being produced
are `null`. The demo polls every 2 seconds while the SDK collects, then every 400 ms until no layer
but `uniqueness` is `null` and `analysis` is `current`, for at most 15 seconds after it has sent the
browser's values. While `analysis` is `previous`, the verdicts and fingerprints in the report are
those of an analysis before the newest evidence, and the demo never shows them as the result of it.
A `heartbeat` of its own adds no values, so after one it goes on showing a `current` analysis.
`uniqueness` arrives with `verdicts` and `adapters`, and is `null` beside them when there is
[too little to compare](visitor-report.md#uniqueness). Polling has its own limit of about 120
requests a minute per session; a `429` is waited out with its `Retry-After` within those 15 seconds.
A server-sent events variant may replace polling later. The report's `storage` also lists the
contributions of earlier sessions that the visitor cookie reaches. `404`: the cookie names no
session, or its data was deleted.

### `PUT /v1/report/contribution`

Body `{"contribute": true}` or `{"contribute": false}`, nothing else. Answers the storage state
(`$defs/storageState`).

- **Opting in** adds the session to the research dataset (`dataset.origin` `opt-in`), sets
  `retainUntil` 30 days later and sets or renews the visitor cookie. Earlier contributions stay as
  they are. `404`: the session cookie names no session. `429`: the visitor's network has stored or
  contributed as much as it may ([capture server API](server-api.md#collection-api)), and nothing
  changes. An opt-in that fails is taken back. When
  it took effect before the failure, the answer is an error that sets the visitor cookie: the
  contribution stands, and the visitor can withdraw it.
- **Opting out** withdraws every contribution of the visitor at once: the current session's, and
  those of the earlier sessions that the visitor cookie reaches.
  - A withdrawn session leaves the research dataset immediately, and with it the statistics and
    the anomaly list. Its data goes at the end of that visit's hour.
  - When that hour is already over, an earlier session is deleted at once, within the request. The
    current session is deleted by the next retention sweep (within a minute by default); until
    then the answer shows it, with `retainUntil` at the end of its hour.
  - An opt-out that overlaps an opt-in of the same visitor wins, whichever was sent first: the
    opt-in is then answered with a storage state that does not contribute, and sets no cookie.
    `DELETE /v1/report` wins in the same way; the opt-in may then get `404`. Every answered opt-out
    clears the visitor cookie, also one whose request had none.
  - The server withdraws the sessions first and clears the visitor cookie last, so no
    contribution is left without a handle. When one of them fails, the others are withdrawn all the
    same, the answer is a `5xx`, and the cookie stays: send the request again.
  - It needs no live session: a request that carries only a visitor cookie withdraws what that
    cookie reaches, and answers the storage state with nothing stored. `404`: neither cookie names
    anything.

### `DELETE /v1/report`

Deletes at once everything the server keeps about the visitor that the request's cookies reach:
the session's state and index, its evidence bundle, its contribution and any re-visit test, and the
same for every earlier session that was contributed under the visitor cookie. It then clears both
cookies and answers the storage state with nothing stored (`stored` and `contributing` false,
`retainUntil`, `revisitTest` and `earlierContributions` null).

- It needs no live session: a request that carries only a visitor cookie deletes the earlier
  contributions that cookie reaches.
- Blobs, the raw files of the evidence, are content-addressed: those no other bundle references are
  garbage-collected, within about 70 minutes, and those other bundles share stay.
- Deleting twice gives the same answer.
- When one of the sessions cannot be deleted, the others are all the same, the answer is a `5xx`, and
  both cookies stay: they reach what is left, so the request can be sent again.

### `POST /v1/revisit-tests`

Body `{}`. Saves the session's current fingerprint for 15 minutes, in memory or with a hard expiry,
and never past the session's `retainUntil`; answers `201` with `{testId, createdAt, expiresAt}`
(`$defs/revisitTest`), and the storage state shows the test. `testId` is random, carries at least
128 bits and uses the URL-safe base64 alphabet. A new test replaces the session's previous one.
`409`: the session's fingerprint is not computed yet. `429`: the session has saved 16 tests.

### `GET /v1/revisit-tests/{testId}/result`

Compares the calling session with the saved one and answers the re-visit result
(`$defs/revisitResult`); the server judges without calling the analysis worker. `match-v0` decides
when both sessions have a matching profile that covers enough of its attributes: `same-visitor`
when it links, `probable-link` when it holds the visitor as a candidate (`held` says why), else
`new-visitor`. Otherwise the layers do (`revisit-layers-v1`): `same-visitor` when the browser
fingerprint matches, `probable-link` when only the device fingerprint does, else `new-visitor`. The demo opens the second visit with a link that carries only
`testId`; the comparison uses the fingerprints alone, and the server keeps no link between the two
sessions. `410`: the test expired and its fingerprint is deleted. `404`: unknown `testId`, as a
test's is once it expired 24 hours ago, or its visitor deleted the visit. `409`: the calling
session's fingerprint is not computed yet.

## Operator endpoints

| Method and path     | Query                                       | Success                 | Errors                            |
| ------------------- | ------------------------------------------- | ----------------------- | --------------------------------- |
| `GET /v1/stats`     | `from`, `to`, `minCount`, `fingerprint`     | `200` report statistics | `400`, `401`, `403`, `404`, `429` |
| `GET /v1/anomalies` | `os`, `kind`, `severity`, `cursor`, `limit` | `200` `{items, next}`   | `400`, `401`, `403`, `429`        |

### `GET /v1/stats`

Query parameters, all optional:

| Parameter     | Meaning                                                                                                                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `from`, `to`  | Window as ISO dates in UTC, both inclusive: from 00:00Z on `from` to the end of `to`. Version 1 accepts them only when they name a stored window; without them, the latest stored window. |
| `minCount`    | k-anonymity threshold. Version 1 serves 10 only.                                                                                                                                          |
| `fingerprint` | Identifier the uniqueness and SMR figures refer to: `browserFP` (default), `deviceFP` or `networkFP`.                                                                                     |

Version 1 serves precomputed statistics only. After each UTC day closes, the analysis worker
uploads the latest complete 30-day window for each `fingerprint` at `minCount` 10, and the server
answers a stored (window, `fingerprint`) pair or `400` with problem details for any other `from`,
`to` or `minCount`. Statistics over arbitrary windows need computation on demand and come in a
later version.

Until the analysis worker's first upload no statistics exist. A request that names no window and
no `minCount` then answers `404` with problem `code` `no-stats`: no statistics have been computed
yet. That is an empty state, not a failure: the dashboard says so and still lists the anomalies,
which do not depend on the statistics. A request that names a window or a `minCount` stays `400`.

The answer follows `schemas/report-stats.schema.json`:

| Field                                                      | Meaning                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `statsVersion`, `generatedAt`, `registryVersion`, `source` | As in the visitor report; `source` is `live`, or `sample` for data the dashboard generates itself.                                                                                                                                                                                                                        |
| `dataset`                                                  | `label` and `origin` (`synthetic`, `lab` or `opt-in`) of the analysis store.                                                                                                                                                                                                                                              |
| `unit`, `window`                                           | Counting unit `browser-instance`, counted once per `window` `{from, to, days}` ([deduplication](dedup.md#5-unit-of-counting-in-analysis)). Every figure below counts these units.                                                                                                                                         |
| `algorithms`                                               | Versions behind the figures, keyed by output, for example `units-browser-instance-v1`, `uniqueness-v2`, `smr-v1`.                                                                                                                                                                                                         |
| `fingerprint`                                              | `{id, algorithm}`: the identifier layer the uniqueness and SMR figures refer to.                                                                                                                                                                                                                                          |
| `minCount`                                                 | The k-anonymity threshold applied.                                                                                                                                                                                                                                                                                        |
| `cohorts[]`                                                | Per OS family: `sampleSize`, `shareUnique`, the unbiased Simpson index `simpson` and Shannon `entropyBits` of the fingerprint.                                                                                                                                                                                            |
| `signals[]`                                                | Per signal and OS (`byOs[]`): `sampleSize`, the browser instances with a value for the signal; `successRate`, the share of attempts that returned a value (not-collected excluded); over those values `distinctValues`, `shareUnique`, `simpson`, `entropyBits`, `topValues[{label, count}]` and `otherCount`; and `smr`. |
| `rules[]`                                                  | Per rule or indicator: `ruleId`, `severity` and, per OS, `byOs[{os, hits, evaluated, sampleSize}]`. `evaluated` counts the units the rule was not skipped on and is the hit rate's denominator.                                                                                                                           |

- **k-anonymity.** A value seen fewer than `minCount` times is never listed: it counts in
  `otherCount`. Per-OS rows of cohorts, signals and rules with a `sampleSize` below `minCount` are
  left out, and so are rule rows evaluated on fewer than `minCount` units. For every signal row,
  the `topValues` counts and `otherCount` add up to `sampleSize`.
- **`smr`** is the single-measurement removal of plan §5.6: the share of uniquely identified units
  that stop being unique when the signal is removed from `fingerprint`. It is `null` for signals
  that are not part of that fingerprint.
- **`simpson`** is Σnᵢ(nᵢ−1)/N(N−1), the chance that two distinct units share a value. Its inverse
  (`simpsonOneIn` in the analysis package) reads "a random pair matches once in X pairs"; it is a
  cohort figure, not the per-visitor `oneIn` of the visitor report.
- **`topValues[].label`** comes from a versioned label function (time zone, screen size, renderer,
  languages, or a hash prefix), so labels stay stable across reports of one version.

### `GET /v1/anomalies`

Rule and indicator hits of single sessions, newest first (`observedAt` descending, then
`sessionId`). By default the list covers only sessions that opted in to the research dataset; an
operator setting widens it to every session the server still keeps. A session whose visitor
withdrew or deleted it leaves the list at once.

Query parameters, all optional: `os` (OS family), `kind` (`bot`, `spoofing` or `privacy`),
`severity` (exact match), `limit` (1 to 100, default 20) and `cursor`. The answer is
`$defs/anomalyPage` of the report-stats schema: `items` and `next`, an opaque cursor for the
following page or `null` on the last one.

Each anomaly is `{sessionId, observedAt, os, browser, kind, ruleId, finding, severity, signals,
params, summary}` with the meanings of the visitor report's evidence, plus:

- `sessionId` is the public session id (`s_…`): a pseudonym, never an address or the cookie
  token;
- `browser` is the browser name and major version, for example `Chrome 143`, never the full user
  agent;
- `kind` is the verdict the hit feeds;
- addresses in `params` (for example `httpIp` and `srflx`) are reduced to their network in CIDR
  notation, `/24` for IPv4 and `/48` for IPv6 (`203.0.113.0/24`, `2001:db8:abcd::/48`); arrays
  such as `srflx` are deduplicated and sorted after the reduction.

## Errors

| Status       | Meaning                                                                                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`        | Malformed body or query parameter, or statistics for a window or `minCount` that is not stored.                                                                               |
| `401`, `403` | Operator endpoints only: no or insufficient operator authentication. Also `403` for a state-changing request from an origin that is not allowed.                              |
| `404`        | No session for the cookie, its data was deleted, or the re-visit test does not exist. For `GET /v1/stats`: no statistics have been computed yet (`no-stats`), an empty state. |
| `409`        | The fingerprint a re-visit test needs is not computed yet; retry once the report is complete.                                                                                 |
| `410`        | The re-visit test expired.                                                                                                                                                    |
| `415`        | A `PUT`, `POST` or `DELETE` request without `Content-Type: application/json`.                                                                                                 |
| `429`        | Rate limit ([deduplication](dedup.md#abuse-limits); about 120 report polls a minute per session); `Retry-After` gives the delay in seconds.                                   |
| `5xx`        | Server failure; the demo says so and offers a retry.                                                                                                                          |

Error bodies are problem details (`application/problem+json`, RFC 9457) with at least `type`
(`about:blank` or a documentation URL), `title` and `status`, and optionally the extension member
`code`, a stable kebab-case name of the error (for example `nonce-reused`), as in the server's
other APIs. The demo relies on the status code alone and never shows the body.

## Cross-origin use, CSRF and CSP

- **Same site.** Serve the API under the demo's origin (for example `/api`) or on a subdomain of
  the same site. A cross-site API would need `SameSite=None` cookies, which browsers that block
  third-party cookies do not send.
- **CORS.** When the API has another origin than the demo, it answers credentialed requests from
  an allowlist of exact demo origins only: `Access-Control-Allow-Origin` with that origin (never
  `*`), `Access-Control-Allow-Credentials: true`, `Vary: Origin` and
  `Access-Control-Expose-Headers: Retry-After`. Preflight requests get
  `Access-Control-Allow-Methods: GET, PUT, POST, DELETE`, `Access-Control-Allow-Headers:
  Content-Type` and `Access-Control-Max-Age: 600`. Operator endpoints never answer the demo's
  origin.
- **CSRF.** `PUT`, `POST` and `DELETE` requests must carry `Content-Type: application/json`, which
  forces a preflight across origins, and an `Origin` header on the allowlist; the server rejects
  others with `403`.
- **Response headers.** `Content-Type: application/json; charset=utf-8`, `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none';
  frame-ancestors 'none'`.

### The demo's content security policy

The demo page runs scripts from its own origin only (`script-src 'self'`, no inline or evaluated
code). Beyond its own origin, its policy names exactly the deployment's own endpoints. The SDK's
probes ([probe parameters](dedup.md#1-collection-plan)) need the last two: a policy without them
blocks a probe before any request leaves the browser.

| Source                                                        | Directives                         | For                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The API origin                                                | `connect-src`                      | The collection and demo APIs (`NUNCHI_DEMO_API_BASE`; empty for sample data).                                                                                                                                                                             |
| `<API base>/cp/`, when the API has another origin             | `style-src`, `img-src`, `font-src` | The CSS probes: the stylesheet `<API base>/cp/<nonce>-<tag>/<version>/s.css` (the plan's relative `cssProbeStylesheetUrl`, resolved against the plan URL) and the loads it triggers below the same path, as background images and `@font-face` fallbacks. |
| `https://*.r.<zone>`, the hosts below the resolver probe zone | `img-src`, `connect-src`           | The resolver probe, which the SDK loads once from a host of its own, `https://<nonce label>-<tag>.r.<zone>/r.gif?t=<fetch tag>` (`NUNCHI_DEMO_PROBE_ZONE`, the DNS probe's zone): as an image, and `connect-src` keeps a `no-cors` fetch possible.        |

- The wildcard covers the probe hosts only: not the zone itself, not `r.<zone>`, and no other
  directive. Without a configured zone the policy has no wildcard at all, the browser blocks the
  resolver probe, and the report's `dns` value is `missing` with reason `unavailable`.
- The probe-host source names `https`, the only scheme the resolver probe uses. Its host is one
  label below the zone, so that a wildcard certificate for `*.r.<zone>` covers it. The probe
  servers also accept extra leading labels, but plans never use them.
- When the API is under the page's own origin, `'self'` already covers the CSS probes.
- ICE (STUN and TURN) is not subject to these directives, and the policy sets no `webrtc`
  directive.
- Any other page that embeds the SDK under a content security policy needs the same allowances.

## Versioning

Paths carry the major version (`/v1/`). Responses follow `reportVersion` and `statsVersion`;
adding fields to a version-1 document is a compatible change until 1.0, as for the collect payload.
