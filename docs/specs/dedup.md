# Duplicate-collection prevention

Within a session, Nunchi collects a browser's signals once and collects them again only when they
may have changed. A new session collects everything: each visit has an evidence bundle of its own.
Duplicates are removed at five layers, so that no single mechanism has to be perfect
([ADR 0005](../adr/0005-dedup-layers.md)).

| Duplicate source                                        | Layer that removes it        |
| ------------------------------------------------------- | ---------------------------- |
| Full collection on every page view or reload of a visit | 1. Collection plan           |
| Several tabs collecting at the same time                | 2. Cross-tab single flight   |
| Retries, `fetch` plus `sendBeacon` sending the same run | 3. Idempotent transport      |
| Identical content stored for many sessions              | 4. Content-addressed storage |
| Frequent visitors counted many times in statistics      | 5. Analysis unit of counting |

## 1. Collection plan

Schemas: [`plan-request`](../../schemas/plan-request.schema.json) and
[`collection-plan`](../../schemas/collection-plan.schema.json).

1. The SDK reads a cheap environment summary (`env`) and computes `envDigest`.
2. It sends `POST /plan` with the summary, the digest and the last `planId` it followed.
3. The server compares the digest and the age of every signal that the session has stored with
   the signal's refresh rule and answers with a plan:

| `mode`      | `reason`                     | SDK action                                         |
| ----------- | ---------------------------- | -------------------------------------------------- |
| `full`      | `new-browser`, `env-changed` | Collect every listed signal                        |
| `delta`     | `stale`                      | Collect only the listed signals                    |
| `heartbeat` | `fresh`                      | Send a payload without signals (records the visit) |
| `none`      | `rate-limited`               | Send nothing                                       |

A session that has stored no `full` payload yet always gets `full` with reason `new-browser`,
whatever the same browser delivered in an earlier one: a plan that skipped those signals would
leave the new bundle without a fingerprint, a report or anything to match. A heartbeat or a delta
that a full session passed on to it changes nothing in that. A
[full session](collect-payload.md#limits) gets the same plan, since the payload of the run goes to
a new session. One case remains: a payload that has no plan of its own (an interaction's or a
consent's), or that is refused for its size alone, may come after the visit's hour or the session's
last payload. It is then the first segment of the new session, which lacks a fingerprint until the
page's next run. `lastPlanId` links nothing to an earlier session. Layers 4 and 5 remove the
duplicates across visits.

4. The SDK runs its collectors with `only = plan.collect` (`RunOptions.only`); collectors outside
   the plan are skipped with reason `plan`. The payload carries `mode`, `planId` and `envDigest`.
5. Without a plan within 1.5 s (network error, old server), the SDK collects `full` without a
   `planId`; layers 3 and 4 still remove duplicates.

### Probe parameters

A plan carries in `probes` the parameters of the active probes that the server runs and the page is
to fire. The server derives them from the plan request's `nonce`: the page nonce for the main run,
and for a later run of the page its unused nonce, the one the previous answer carried. The server
builds these values; the SDK never builds or parses probe names or credentials, so their format can
change without an SDK release: it uses `iceServers` and `resolverProbeUrl` as given, the probe URL
with its query, and resolves `cssProbeStylesheetUrl` against the URL of the plan request.

| Plan                | `probes`                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| `full`              | `resolverProbeUrl` and `cssProbeStylesheetUrl`, and `iceServers` when the plan collects `media.ice` |
| `delta`             | `iceServers` when the plan collects `media.ice`, and what the visitor has only now consented to     |
| `heartbeat`, `none` | none: the plan has no `probes`                                                                      |

- Each member is there only when the server runs its probe, and a plan that would carry none of them
  has no `probes` member at all. A deployment that runs no probe therefore never sends one.
- Each is there only when the request's `consentLevel` includes the tier of its signal: T0 for
  `resolverProbeUrl`, T1 for the others. When a visitor consents to T1 after the session's full
  run, the first `delta` plan that asks for T1 signals carries `cssProbeStylesheetUrl` too.
- `collect` lists `media.ice` exactly when the plan carries `iceServers`. The resolver and the CSS
  probes are server-side signals, which `collect` never lists: a page that gets their URLs fires
  them.
- A plan for a nonce whose probe window is over (10 minutes after its issue, below) carries no
  `probes` and does not collect `media.ice`, since nothing would be recorded.

| Field                   | Use                                                                                                                                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `iceServers`            | Passed unchanged to `RTCPeerConnection` (`media.ice`). TURN refuses the allocation with 486 by design; the collector records `icecandidateerror`.                                                                                                      |
| `resolverProbeUrl`      | Loaded once, as an image or a `no-cors` fetch (`net.dns.resolver`). It answers with `Timing-Allow-Origin: *`, so Resource Timing shows the DNS time.                                                                                                   |
| `cssProbeStylesheetUrl` | A path relative to the URL of the plan request. The SDK resolves it against that URL and inserts the result as `<link rel="stylesheet">`, only when the page does not render the CSS probes on the server; needs the probe markup of the same version. |

Value formats, shared with the probe servers:

- A probe nonce is groups of lowercase letters and digits joined by single underscores, at most 63
  characters (`n_3b7e19c25d4f8a60`).
- Channel tag: 16 lowercase base32 characters (`[a-z2-7]{16}`) that the server derives from the
  nonce with an HMAC, one per channel: DNS, fetch and CSS. The three tags differ, so a probe name
  seen in plaintext DNS opens neither the resolver probe's fetch nor `/cp/`: the fetch tag travels
  only inside HTTPS. A name, fetch or path without its valid tag gets NXDOMAIN or 404.
- Resolver probe: `https://<nonce label>-<tag>.r.<zone>/r.gif?t=<fetch tag>`, where the nonce label
  is the nonce with `_` replaced by `-` (host names cannot contain `_`), `<tag>` is the DNS channel
  tag and `<fetch tag>` is the fetch channel tag. A fetch whose query does not parse, or does not
  hold the fetch tag as its only `t` value, gets 404. A wildcard certificate for `*.r.<zone>` covers the name. The probe
  servers also accept extra leading labels, but a wildcard certificate does not cover them, so
  plans never use them. The URL names a port when browsers reach the server's TLS at another one
  than 443.
- CSS probe stylesheet: `cp/<nonce>-<tag>/<catalog version>/s.css` with the CSS channel tag, a
  path relative to the URL of the plan request, without a leading slash. Resolved against that URL
  it stays under the collection API's base, whatever host or path prefix the API is served under: a
  plan requested from `https://demo.example/api/plan` gives
  `https://demo.example/api/cp/<nonce>-<tag>/<catalog version>/s.css`. This needs the plan
  endpoint and the probes under the same base: the plan at `<base>/plan`, the probes under
  `<base>/cp/`. An absolute URL, a root-relative path, `.` and `..` segments and a query are not
  allowed (schema `pattern`), and the SDK ignores such a value, so a plan cannot make a page load a
  stylesheet from anywhere else. The stylesheet refers to its hit URLs relative to itself. A page of
  another origin than the API links it with `crossorigin="anonymous"`, also in the frame below, so
  that the browser lists the loads that it triggers (Resource Timing) and the SDK learns when they
  are over. The stylesheet and its hit URLs therefore answer with `Access-Control-Allow-Origin: *`.
- CSS probe markup: the markup of a catalog version links the stylesheet a second time, from
  inside the frame that measures scroll bars (`<iframe srcdoc>`), through a `{{stylesheet}}` token.
  A page that embeds the markup replaces the token with the stylesheet URL it links, escaped twice
  since the token sits in a `srcdoc` attribute (`embedMarkup` in `@nunchi/css-probes`,
  `cssprobe.EmbedMarkup` on the server). The SDK does this with the URL it resolved. If the token
  is left in place, or the frame does not load for any other reason, the scroll bar measurement is
  missing and `controlsLoaded` is false; every other value is still decoded.
- TURN credentials follow the TURN REST API (coturn `use-auth-secret`): `username` is
  `<expiry in Unix seconds>:<nonce>`, `credential` is `base64(HMAC-SHA1(secret, username))`, realm
  `nunchi`. They expire 10 minutes after the nonce was issued, when its probe window ends.

Probe parameters are valid for 10 minutes after that nonce was issued, and only until a payload
consumes it: the probe servers record no evidence for an expired or consumed nonce. A later run
that starts more than 10 minutes after its nonce was issued therefore records no probe evidence.
When the window of a nonce ends with probe evidence recorded and no payload, the server closes the
nonce and seals that evidence. Ingest still takes the nonce's one payload after the window, until
`nonceExpiresAt` (24 hours after the issue) or the end of the visit, one hour after the session
started, whichever comes first, but only from the holder of the session's cookie, on a page of an
allowed origin (the API's own origin included, which a deployment must list): a sealed bundle names
the nonce, so the nonce alone proves nothing. The SDK sends every collection request with
credentials, so both the page and a later page of its tab that sends the kept payload carry the
cookie. Without the cookie, or from a page of another origin, the answer is `403 unknown-nonce`,
and the SDK drops that payload like any other refused one.
The SDK therefore runs the probes in the main run and finishes them before it sends the main
payload: ICE gathering completed (or the connection closed), the resolver probe loaded, and the
CSS probe stylesheet and the hit URLs it refers to loaded. That includes the requests of the
markup's scroll bar frame (its copy of the stylesheet, `control.frame` and the scroll bar hits),
which only the frame document's Resource Timing shows: the frame is a `srcdoc` document of the
page's origin, so the SDK reads them through `iframe.contentWindow.performance`. Evidence that
arrives after the payload was accepted may be dropped.

The probes get 5 seconds. When that time runs out while the CSS probe loads are not over, the SDK
takes the probes off the page and requests the version's cut-off URL
(`<prefix><nonce>-<tag>/<version>/cutoff`, issue #83) before it sends the payload, waiting at most
two round trips of the stylesheet (0.4 to 2 seconds) for its answer. The server records it, and the
decoders then leave out the probes that did not load instead of reading them as false; analysis
suite `derive-v4` hashes such a set as its catalog, version and that it was cut off, and suite
`derive-v5` hashes a measurement that loaded two intervals (Firefox lays text out once before its
fonts are ready, issue #50) as the one whose last load came last. The loads are
over when Resource Timing lists every plain background image and a candidate of every `image-set()`
that loads one in this browser, and no probe font is loading, both before the limit and at it. A set
loads one when a candidate has no type (a set by resolution) or has a type that CSS takes. The SDK
asks CSS from memory, with no load: an element whose `content` is an `image-set()` of a small sample
of the type and a PNG of another width shows the sample where CSS takes the type, as its width tells
beside an element that shows the PNG alone. Where it shows neither, as where the page's policy
forbids `data:` images, the SDK decodes the sample instead (`createImageBitmap` of a `Blob`) and
takes a type that decodes. A set of types that the browser does not take loads nothing and is left
out. A set whose types it cannot tell (no sample, or neither way works) counts only when the last
listed load came less than a round trip of the stylesheet before the limit. The payload tells the
server too (`probes.cssCutOff`, the catalog version): the cut-off request can be cancelled, blocked
by the page's policy or come after the payload, and ingest then records the cut itself, under the
payload's nonce before the payload uses it up (`data.source: "payload"`). A payload sent by a
beacon before the probes ended carries no such field. Firefox lists no image that a stylesheet of
another origin loads, only those of a sheet that the page makes. So in Gecko (told by
`CSS.supports('-moz-appearance', 'none')`, not by the user agent string), when the stylesheet has
another origin, the SDK links it before the probe markup is on the page and, once it is in, turns
it off, adds the markup and has the page adopt a copy of its rules (`adoptedStyleSheets`, URLs made
absolute); the probe frame links no stylesheet and adopts a copy without the font rules once it has
loaded. Every load comes from a copy, once. Chromium and WebKit, which list those loads, link the
stylesheet with CORS and its markup at once: WebKit on a device whose CPU is short lost more loads
to the limit with the copies, which come one step after the other. Not `media="not all"` either:
WebKit holds back a stylesheet whose media does not match while the page has other loads under
way. Where the rules cannot be copied, the stylesheet is turned on again
(and the frame links it), as before, and Firefox's cut-off images are not detected and still read
false.

A page that sets a Content Security Policy has to allow the probes, or they fail as the policy's
own console errors:

- `img-src` and `connect-src`: `https://*.r.<zone>`, the resolver probe (loaded as an image or
  fetched).
- `style-src`, `img-src` and `font-src`: `<API base>/cp/`, the CSS probe stylesheet and the hit
  URLs it refers to.
- `img-src`: `data:`, for the samples that tell which image types CSS takes. Without it each sample
  and the PNG beside them is one more violation: a console error, and a report to the policy's
  `report-uri` or `report-to` where it names one. The SDK then decodes the samples instead.

### Environment summary and `envDigest`

`env` holds `userAgent`, `uaBrands` (`brand/majorVersion`), `platform`, `languages`, `timeZone`,
`screen` (`[width, height, colorDepth]`), `devicePixelRatio` and `hardwareConcurrency`. Volatile
values (window size, battery, network quality) are left out on purpose: they would change the
digest on every visit. Its strings are well-formed: the SDK clips them without splitting a
surrogate pair and replaces unpaired surrogates with U+FFFD before computing the digest, so the
plan request is I-JSON and the digest covers exactly what is sent (the raw records keep the exact
values).

`envDigest` is the lowercase hex SHA-256 of the UTF-8 bytes of the canonical JSON of `env`:
object keys sorted, no insignificant whitespace, arrays in their original order, numbers in their
shortest round-trip form and strings as `JSON.stringify` writes them (RFC 8785; the same form every
JSON document in an evidence bundle uses, see
[canonical JSON](evidence-bundle.md#canonical-json)). The SDK's `stableStringify` produces this form
for these inputs. `scripts/validate-registry.mjs`, the Go contract tests and the Python tests check
that the examples follow it.

### Refresh rules

The registry field `refresh` decides when a session collects a signal again: on a later page view,
reload or run, or in another tab. When it is absent, the default for the signal's stability
applies. A visit lasts an hour, so the intervals matter only for lab sessions, which last longer:

| Stability | Default                                            |
| --------- | -------------------------------------------------- |
| `S`       | every 30 days, or earlier when `envDigest` changes |
| `M`       | every 7 days, or earlier when `envDigest` changes  |
| `V`       | once per session                                   |

A plan lists only signals that the registry marks `implemented`, those it marks `research` when
the request's `consentLevel` is `T4`, and `media.ice` exactly when the server has ICE servers to
give ([`probes.iceServers`](#probe-parameters)). A signal that a payload does not name stays
due: a page may run with a collector list of its own, so its silence proves nothing. A page whose
SDK lacks a listed collector is asked for it again, which costs one small payload a page.

Passive signals (`server` or `css` contexts only) are captured whenever traffic arrives; layer 4
deduplicates them. A signal is also collected again when its registry `version` changes (its raw
shape changed) or when the visitor grants a consent tier it needs. The generated constants expose
the effective rule as `SIGNALS[id].refresh` (TypeScript), `RefreshEverySession` /
`RefreshTTLDays` / `RefreshOnEnvChange` (Go) and `refresh_*` (Python).

## 2. Cross-tab single flight

- Only one tab per session collects. The SDK takes the Web Lock `nunchi:collect:<sid>` with
  `ifAvailable: true`; a tab that does not get it waits for the result on the `BroadcastChannel`
  `nunchi:<sid>` instead of collecting.
- Where Web Locks are unavailable, a `localStorage` lease `nunchi:lock:<sid>` (`owner`,
  `expiresAt`) is used, valid for `plan.lockTtlMs` (default 15 s). Races are tolerated because
  layer 3 still deduplicates.
- Within one page, repeated SDK calls return the same in-flight promise.

## 3. Idempotent transport

- `payloadId` is a UUID (version 7 recommended) created once per payload and kept in
  `sessionStorage` until the server acknowledges it, so a retry after a reload reuses it.
  `attempt` counts the sends. It is written in the canonical form, 36 characters with lowercase
  hexadecimal digits, as `crypto.randomUUID()` returns it. Ingest answers any other spelling (upper
  case, `urn:uuid:`) with `400`: the id is compared as a string and names a file in the bundle, so
  one UUID must have one spelling.
- A run is sent with `fetch` (`keepalive`) and, on `pagehide`, with `navigator.sendBeacon`;
  whichever arrives second is a duplicate.
- Ingest stores each `(sid, payloadId)` once. A repeated pair is answered with
  `200 {"status": "duplicate"}` and not stored again.
- A nonce may be reused only with the same `payloadId` (a retry). Reusing it with a different
  `payloadId` is a replay and is rejected with `409`.
- A follow-up payload of the same page (interaction or consent phase, or a later run) uses the
  `nonce` of the previous answer ([collect payload, Answer](collect-payload.md#answer)). A later
  run asks for its plan with that nonce first.
- A full session answers `413 session-full`: one that holds its maximum of payloads, or that the
  visitor contributed and whose visit is over. The SDK asks `POST /session` for the session the
  server starts instead and sends the payload there, only when that session replaced the payload's
  (`replaced`) and the payload is less than an hour old, under a `payloadId` derived from the
  original's, so every tab that moves the same kept payload sends the same pair
  ([collect payload, Limits](collect-payload.md#limits)).

## 4. Content-addressed storage

- Blobs and large raw values are stored once, keyed by SHA-256, across all sessions; bundles
  reference them by hash. The address is the integrity proof.
- Within a session, identical network captures (the same ClientHello on several connections, the
  same HTTP/2 SETTINGS) are stored once with `occurrences` in the manifest.
- Every accepted payload appends a segment to the session's bundle (`manifest.segments`); `delta`
  and `heartbeat` payloads extend the existing bundle instead of creating a new one. Its envelope is
  kept as `client/payloads/<payloadId>.json`, so that each segment can be replayed
  ([payload envelopes](evidence-bundle.md#payload-envelopes)).
- Exported bundles are self-contained: referenced content is copied in, so reproducibility never
  depends on the store.

## 5. Unit of counting in analysis

- The unit is the browser instance: the first-party stored identifier when present, otherwise the
  linked `visitorId` (plan, section 5.5).
- Population statistics (uniqueness, Simpson index, SMR) count each unit once per reporting
  window (default 30 days), using its latest full observation.
- Traffic flagged as automation is reported separately.
- Every report states its unit, window and sample size.

## Abuse limits

- Per session: at most 10 plan requests and 20 payloads per minute; per IP `/24` prefix the limits
  are higher and configurable. Above a limit the plan is `none` with reason `rate-limited`, and
  payloads are answered with `429`.
- Payload size limits: [collect payload](collect-payload.md#limits).

## Privacy

Environment summaries, plans and segments are personal data like every other signal and follow the
same retention. Plans contain no identifiers besides `planId` and, inside `probes`, the page nonce
(in probe host names and paths and in the TURN username).
