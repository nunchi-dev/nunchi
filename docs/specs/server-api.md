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

| Endpoint              | Request                                                                                                                                                       | Answers                                                                                                                                                                                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /session`       | No body. The session cookie when the page already has a session.                                                                                              | `200 {sid, nonce, nonceExpiresAt, registryVersion, replaced}` with the session cookie ([Sessions](#sessions)); a new session when the cookie's session is full (_Session limits_ below); `403 origin-not-allowed` from a page of another site ([cross-origin requests](#cross-origin-requests)); `429`.                                       |
| `POST /plan`          | Plan request (`schemas/plan-request.schema.json`, at most 8 KiB, gzip allowed).                                                                               | `200` collection plan; when rate-limited, `200` with `mode: none` and `reason: rate-limited`; `400`; `403 unknown-nonce`; `409 nonce-reused` (a used nonce, or another session's); `413`.                                                                                                                                                     |
| `POST /collect`       | Collect payload ([collect payload](collect-payload.md)); gzip with `Content-Encoding: gzip`, or detected by its magic bytes, as `sendBeacon` sets no headers. | `200 {status: "stored", payloadId, segment, nonce}`; `200 {status: "duplicate", payloadId, nonce?}`; `400`; `403 unknown-nonce`; `409 nonce-reused`; `413`, also `413 session-full` and `413 too-large` (_Session limits_ below); `404 no-session` (the session was deleted meanwhile); `429` and `503 payload-in-flight` with `Retry-After`. |
| `PUT /blobs/{sha256}` | The raw bytes of a blob sent with `encoding: upload`, at most 16 MiB, and a [session proof](#blob-uploads).                                                   | `201 {status: "stored", sha256}`; `200 {status: "exists", sha256}`; `400 digest-mismatch`; `400 size-mismatch`; `403 no-session`; `410 upload-closed` (the [upload window](#blob-uploads) is over); `413`; `429` with `Retry-After`.                                                                                                          |
| `GET /conn`           | None.                                                                                                                                                         | `200`: the decoded captures and fingerprints of the requesting connection, credentials replaced ([Captures and credentials](#captures-and-credentials)). A lab view.                                                                                                                                                                          |

- **Text.** Bodies must be I-JSON: valid UTF-8, and no unpaired surrogate escape such as `\ud800`.
  Arrays and objects nest at most 56 levels deep (`[]` is one level), so that the documents that
  embed a raw value stay within the 64 levels every reader of a bundle parses
  ([collect payload](collect-payload.md#limits)).
  Otherwise the answer is `400`. The SDK sends a string that is not well-formed as a tagged value
  (`{"$js": "string", "v": [UTF-16 code units]}`), never as a lone surrogate.
- **Digests.** `envDigest` is recomputed from `env`, and a mismatch is `400`.
- **Blob references.** `blobs[].ref` must equal `blobs[].sha256` (`400 invalid-blob` otherwise).
  Inline blobs must match their declared digest and size.
  - Every entry of a record's `blobRefs` must be the `ref` of an entry in the same payload's
    `blobs` (`400 invalid-blob` otherwise): what an earlier payload declared does not count.
  - A payload gives one digest one size.
  - An uploaded blob must have the size its payload declares, whichever arrives first.
    Otherwise the payload is `400 invalid-blob` and the upload `400 size-mismatch`. The size is
    checked while the body is read, so a refused upload stores nothing.
  - A payload may be accepted before the uploads it declares. The bundle lists each declared
    upload it does not hold in its manifest's `missingBlobs` ([Blob uploads](#blob-uploads)).
  - An upload never deletes a blob: blobs are shared by digest. An upload of content the server
    already has is stored again, which checks it and repairs a damaged copy (`200 exists`).
  - A payload's declarations are checked after its nonce, so a payload that proves no session
    costs no blob lookup.
  - The manifest lists the size of the stored content.
- **Sizes.** Payload limits answer `413` before schema validation, so an oversized array is `413`,
  not `400`. Compressed bodies may have at most 4 MiB; inflated bodies at most 16 MiB. A body
  counts at the larger of its inflated size and the size of its canonical form
  ([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)), which is what ingest stores: a number
  spelled `1e20` counts the 21 digits it is stored with. Ingest measures it before it stores
  anything.
- **Session limits.** A session holds at most 64 payloads whose bodies count 16 MiB in all, and
  128 bound connections, because every reseal reads them all. Uploaded blobs do not count. The
  size is computed before anything is written.
  - A payload past these limits is `413 session-full`, and its session is _full_. So is a session
    that holds its maximum of payloads or bytes, or of connections when the request's connection
    is not one of them.
  - A visitor session is one visit, so that a bundle's evidence is all of one moment. Once the
    visit's hour is over, a session that its visitor contributed counts as full: payloads and
    uploads that name it get `413 session-full`, and it binds no more connections. The session
    that replaces it is not contributed until the visitor opts in again. Lab and synthetic
    sessions have no visit.
  - `POST /session` never resumes a full session. It starts a new session, with a new `sid`, token
    and nonce, and the page sends its later payloads there.
  - A full session has one replacement. Requests with its cookie that overlap, or retry after a
    lost answer, all get the same new session, each with a token and nonce of its own.
  - The full session is kept for its own retention (an hour for a visit, 30 days if its visitor
    contributed it; lab and synthetic sessions as configured) and stays full. Its other pages and
    kept payloads still name it: their payloads get `413 session-full` and move to the new
    session in the same way ([collect payload](collect-payload.md#limits)). What it holds is
    sealed and analysed as usual. `/plan` with its open nonce still gets a plan, a full one, and
    the payload that follows gets `413 session-full`: it moves to a session that holds nothing
    yet ([deduplication](dedup.md#1-collection-plan)).
  - The cookie of the new session counts as the cookie of each session that it replaced, since no
    browser holds theirs any more. A late payload of a closed nonce ([Nonces](#nonces)) therefore
    reaches the `413` and moves, and an upload that names a replaced session with `Nunchi-Sid` is
    filed there ([Blob uploads](#blob-uploads)).
  - The new session records the sessions it replaced, so deleting it or opting out of it reaches
    them too ([demo API](demo-api.md)). A contribution covers only the session it was made on.
  - Every `POST /session` answer lists those of them that are still kept, oldest first, in
    `replaced` (`[]` when there are none), also when the page resumes the new session. The SDK
    moves a kept `session-full` payload only from a session in that list
    ([collect payload](collect-payload.md#limits)). A session started without a cookie, or after
    a deletion, replaced none.
  - A payload whose body counts more than a whole session holds is `413 too-large`, and its
    session stays as it is: a new session could not take it either.
  - Payloads that arrive together reserve their room before anything is written. They never pass
    the limits together, and a refused payload writes nothing.
  - A connection past the limit is not bound.
- **Rates.** Per-session limits follow [deduplication](dedup.md). Per-prefix limits (IPv4 `/24`,
  IPv6 `/48`) are 600 sessions, 1,200 plans, 2,400 payloads, and 12,000 requests of every kind
  a minute by default. A request past a limit gets `429`, but a plan is then `none`, since a page
  that gets no plan collects everything. A CORS preflight counts as nothing. One session is resumed
  with `POST /session` at most 30 times a minute. Requests for probe resources (`/cp/` and that of
  the resolver probe) count apart, 60,000 a minute for a prefix: a page makes about a hundred.
- **Connections.** One prefix has at most 1,536 connections open at once and opens at most 2,400 a
  minute by default, over TCP and [HTTP/3](#http3) together. One past either is closed, or refused,
  before anything of it is read or recorded.
  - Over TCP alone these never bind before the sessions do: a browser keeps at most two connections
    for a visit, and one without a request is closed after 30 seconds, so the 600 visits of a
    minute have at most 1,200, also when they all come at once. One connection carries at most 100
    requests at a time.
  - With HTTP/3 and the resolver probe on, a visit has up to four: two over TCP, one over HTTP/3 and
    one to its [probe host](#probes). The 600 visits of a minute then still open no more than 2,400,
    but at one moment the connections bind first, at 384 visits of one prefix.
  - The captures of a prefix's connections take at most 256 MiB per clock hour by default. The
    first flight of an HTTP/3 connection and its SETTINGS count eight times their size, since the
    server keeps them in memory: about 64 KB for one of a browser, so some 4,000 of them alone use
    up the hour's share.
    Past it a connection, over HTTP/3 or TCP, is served as any other, but its captures are not
    stored: its `dropped` count in `network/connections.jsonl` says so.
- **Probe evidence.** The sessions that one prefix started add at most 30,000 probe observations a
  minute and 128 MiB of them per clock hour by default, whatever address a probe says that they come
  from; one counts at least 512 bytes. The budgets of a nonce and of a session ([Nonces](#nonces))
  bound each of them, and this what they add up to. An observation past it is refused and counted
  like one past those budgets, in `network/dropped.json`.
- **Contributions.** What the server keeps in memory for 30 days has a bound of its own: 128 MiB in
  30 days, of the sessions that one prefix started and whose visitors opted in. All that a session
  has there counts, at its first opt-in and after that as it comes: its probe observations, the
  records of its payloads, its connections with the first flights of those over HTTP/3, and 32 KiB
  for itself. Past the bound, as long as the visitor does not opt out again:
  - an opt-in gets `429`, with a `Retry-After` to the end of the 30 days, and changes nothing;
  - a payload gets the same `429`;
  - an observation is refused;
  - a connection is bound without its captures, which its `dropped` counts, or not at all when the
    session has four or when another session uses it.

  Opting out gives no room back. An opt-in that fails does. An opt-in after an opt-out counts
  2 KiB, for the four items that the two append to the bundle feed.

  A session opts in under at most 16 visitor ids, saves at most 16 re-visit tests and has at most 16
  cookies. Past that the request gets `429`.
- **Storage budget.** One prefix makes the server store at most 1 GiB per clock hour (UTC) by
  default: payloads at their stored size and 16 times the record of each that the server keeps in
  memory (at least 2 KiB), charged before their nonce is claimed, uploads at the length they
  announce (16 MiB when they announce none), charged before the body is read, and what each reseal
  of a session stores new (its manifest and rewritten network files), charged to the network that
  started the session even past the budget.
  Past it, payloads, uploads and opt-ins get `429` with a `Retry-After` that runs to the end of
  the hour. `POST /session` still works, and an opt-out takes effect at once, but the reseals that
  these, uploads and probes cause wait for the next hour. The session limits bound one session;
  this bounds what the sessions of one network add up to. Opting out of a session that is not
  contributed changes nothing.
- **Turns.** What handling a client's document costs depends on its shape, and a few KiB of gzip
  can hold a costly one. So the server measures it instead of guessing.
  - Once the bytes of a request are read, everything the server does with what its client sent, now
    or earlier, happens in the turn of its prefix: decompressing, parsing and storing a payload,
    storing an upload, reading what a session holds for `POST /session`, `GET /conn` or the
    [demo API](demo-api.md), and resealing it. A prefix has one turn at a time, and its turns take
    at most 30 seconds a minute by default, as each server process measures them.
  - Past the 30 seconds, its requests get `429` with a `Retry-After` that runs to the end of the
    minute; payloads and uploads get it before their body is read. An opt-out and a deletion take
    effect all the same, and only the reseal that an opt-out causes waits.
  - The requests of a prefix hold at most 64 MiB at once by default: the bytes of bodies read so
    far, also while they wait for their turn, and of reports on their way. A request that would
    hold more gets `429` with a `Retry-After` of 10 seconds.
  - So one network cannot take the server's time or memory from the others. A flood from many
    networks is for the operator's front end to keep out.
  - A plan request takes no turn, since a page waits only 1.5 seconds for its plan. It counts as
    a request and toward the 64 MiB, and past either the plan is `none`. Its rate counts before
    anything of the request is read, the request is at most 8 KiB, and it reads only small records
    of its session.
- **Parsing.** The server counts the JSON values of a payload while it decompresses it
  ([how](collect-payload.md#limits)), before it parses anything.
  - A payload with more than 400,000 values is `413 too-large`. Any other is parsed only when its
    nonce was issued to its `sid`, and within the session's payload rate.
  - The server parses at most 1.6 million values at once, whatever networks they come from, and
    the next body waits. Every 42 bytes of a body count as a value at least.
  - A report shows what the server reads of each bundle once. It reads the members that the report
    shows, and nothing of a raw value over 256 KiB, which the report gives as `unavailable`.
  - Numbers are validated as the doubles that they mean: `1e-999999` is `0`, and one that no double
    holds (`1e400`) is `400`.
- **Reseals.** A payload reseals its session at once. So does the first `POST /session` of a
  session in a minute that shows something new, such as a connection; the reseal sweep seals what
  the others show, within about a minute.
- **Plans.**
  - A plan looks at its own session alone: a session without a `full` payload gets a full plan,
    whatever the same browser delivered before ([deduplication](dedup.md#1-collection-plan)). `lastPlanId` links
    nothing. A `planId` is public anyway: every payload and manifest carries one.
  - A failed or timed-out result leaves its signal due for the next plan.
- **Duplicates.** Each `(sid, payloadId)` is stored once. A repeated send answers `200 duplicate`
  and changes nothing: its connection is not bound to the session. A send that finds the payload
  still being stored by another request (`fetch` and `sendBeacon` racing) waits up to two seconds
  for it. If it is still pending then, the answer is `503 payload-in-flight` with `Retry-After`,
  never `duplicate`: the other request may still fail. A claim whose request vanished expires
  after two minutes, so a retry can store the payload.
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

### Captures and credentials

Every request head the server captures is stored without credentials: `network/h1-request.bin`,
`network/h2-preface.bin`, the `net.http.headers` and `net.http2.frames` records, and `GET /conn`.
This is the one exception to lossless raw capture ([ADR 0002](../adr/0002-raw-evidence-first.md)). Before a capture leaves the capture
code, the server replaces:

- the value of every cookie in `Cookie`: the `nunchi_sid` token, `nunchi_vid`, and any site-wide
  cookie of another service that reaches the API;
- the credentials of `Authorization` and `Proxy-Authorization` (the scheme stays);
- `Nunchi-Nonce`;
- page nonces (`n_` or `n-` and 32 hex digits) in the request target and in `Referer`, `Origin`,
  `Host` and `:authority`, where probe URLs and probe host names carry them. Only the nonce's
  digits are replaced; the rest of the value stays as sent.

What the network fingerprints read stays as sent, apart from those values:

- header names, their case and order, separators and line endings;
- the length of every value;
- frame sizes and HPACK representations.

JA4H's last section (d) hashes cookie values, which the server does not keep: it computes every
fingerprint from the stored bytes. It keeps JA4H's sections a to c as `ja4h-abc-v1`, which are
what any JA4H implementation computes, and does not compute section d
([evidence bundle](evidence-bundle.md)).

Each replaced character becomes `x`, both in HTTP/1 and in an HPACK literal that is not
Huffman-coded. A Huffman-coded literal keeps its length in bytes: the characters that replace a
value depend on how many they are, the literal's length and the characters it keeps, never on
the ones replaced. So every string, frame and header block keeps its length, the capture decodes
as before, and nothing of a replaced value is stored but its length. The capture's meta lists the
first 64 values replaced as `redacted: [{field, cookie?, length}]`, a cookie name cut to 64
bytes, and counts the others as `redactedOmitted: {values, length}`. An HTTP/2 header block that
cannot be decoded may hold a credential nobody can locate, so it is dropped together with what
follows it (`dropped`: the bytes removed).

### Nonces

- The server issues nonces only to a session's cookie holder: in `POST /session`, and as the
  follow-up nonce of a payload that the holder of an unused nonce sent.
- A nonce is _open_ while it is issued (24 hours, until `nonceExpiresAt`) and neither a payload
  used it nor the server closed it. Only an open nonce can add evidence:
  - a live plan or payload must carry one, issued to its `sid`. Otherwise the answer is
    `403 unknown-nonce`, or `409 nonce-reused` for a used nonce or another session's. The check
    cannot be turned off; only [replay mode](#replay-mode) accepts stored nonces;
  - probes record observations for a nonce during its _probe window_, the 10 minutes after its
    issue.
- When a nonce's probe window ends with observations recorded and no payload, the server closes
  the nonce and seals its observations into the session's bundle, by the sweep that runs every
  minute by default. The probe evidence of a page whose payload never arrives is therefore
  bundled long before a visit's hour ends.
- A nonce closed this way still takes its one payload, but only from the session's cookie holder
  on a page of an [allowed origin](#cross-origin-requests), until `nonceExpiresAt` or the
  session's end. `/collect` with that session's cookie and an allowed `Origin` is accepted like an
  open nonce's payload: it consumes the nonce and gets the follow-up nonce, and the next reseal
  joins the payload to the observations sealed under the nonce. Its declared uploads follow the
  used-nonce rule ([Blob uploads](#blob-uploads)). `/plan`, probe observations, and `/collect`
  without both get `403 unknown-nonce`, and the nonce proves no upload. The SDK drops a payload refused this way, so a
  page whose cookie cannot be sent (a third-party context) loses a payload that arrives after its
  nonce's window. `nonceExpiresAt` is the latest time a nonce can be used.

  A browser attaches the cookie to a request that any site makes, and sends that site's `Origin`
  with it, so the cookie alone would let whoever reads the nonce in a bundle use it through the
  visitor's browser. A browser sends `Origin` from a page of the API's own origin too: a
  deployment that serves pages there lists that origin as well.
- Probe servers queue what they receive. An observation received before its nonce closed, by its
  probe window or by a payload, is still taken for 10 seconds after the close, and sealed by a
  later reseal; one received later is refused.
- What probes record is bounded: one observation takes at most 32 KiB as the bundle writes it, a
  nonce 1,024 observations of 2 MiB in all, and a session 8,192 of 8 MiB over its whole lifetime,
  so an opt-in that keeps it for 30 days gives it no more room. The server refuses an observation
  past a budget and counts it, by kind, in the bundle's `network/dropped.json`
  ([evidence bundle](evidence-bundle.md#records)).
- A session takes probe observations only during its visit, which lasts as long as the session is
  kept without an opt-in (one hour for visitor bundles): a nonce issued later records none, and
  the session's own records end once the visit's last nonce can no longer probe.
- A payload consumes its nonce. The nonce may be used again only by a retry with the same
  `payloadId`, which answers `duplicate`; with any other `payloadId` the answer is
  `409 nonce-reused`.
- Bundles name only nonces that no one holding a bundle can use: those their payloads used, and
  those of probe observations whose nonce a payload used, the server closed, or which expired
  unused. A nonce the server closed can still take its one late payload, but only from a page of
  an allowed origin with the session cookie. The observations of an open nonce stay out of the
  bundle until a payload uses the nonce or its probe window ends.
- So nothing a bundle holds adds evidence:
  - Resending a stored payload from a bundle answers `duplicate` and changes nothing. It carries no
    follow-up nonce, which only the cookie holder gets.
  - A used nonce cannot ask for a plan, bind a connection or carry a probe observation. It proves
    an upload only of bytes that the bundle names by digest, and a refused one changes nothing.
  - A closed nonce takes a payload only from a page of an allowed origin with the session cookie.
  - The chain of nonces therefore always starts at the cookie holder.

### Blob uploads

`PUT /blobs/{sha256}` takes one of two session proofs:

- The session cookie. The request's connection is then bound to the session, as for any request of
  the cookie holder.
- Where the cookie cannot be sent, `Nunchi-Sid` with a `Nunchi-Nonce`. The nonce must be an open
  nonce of that session, or the nonce used by the payload that declares this blob with
  `encoding: upload`. Such an upload binds no connection. With a used nonce it can only deliver
  bytes the bundle already names by digest, and only during that payload's upload window.

The public id alone authenticates nothing. An upload is filed under the cookie's session, unless
`Nunchi-Sid` names another one that the request proves: one that the cookie's session replaced
([session limits](#collection-api)), or one that `Nunchi-Nonce` proves. Such an upload binds no
connection either.

What a session takes depends on the blob:

- **Not declared yet.** A blob that no payload of the session declares is taken, ahead of its
  payload.
- **Declared and missing.** A blob that a payload declares and the bundle does not hold is taken
  only during the _upload window_ of a payload that declares it, while the session lives. The
  bundle then holds the blob instead of listing it in `missingBlobs`: the first such upload of a
  session in a minute reseals it at once, and the reseal sweep seals the later ones together
  within about a minute, so uploads one at a time do not rewrite the bundle for each.
  After the window, an upload of it is answered `410 upload-closed`, and its `missingBlobs` entry
  is final. A later payload that declares the blob again opens a window of its own.
- **Held.** A blob the bundle holds may be sent again, which changes nothing.

An upload of a declared blob that is refused for its size or digest, or as too large, marks the
blob `rejected` in `missingBlobs` until an upload in the window brings it; a blob whose upload
never came is `not-received` ([evidence bundle](evidence-bundle.md#records)). Only an upload that
the cookie or an open nonce proves marks it: bundles name the used nonces, and whoever holds one
must not change what the next bundle says.

A session whose visit is over takes no upload: `413 session-full`.

| Limit         | Value                                                                    |
| ------------- | ------------------------------------------------------------------------ |
| Uploaded blob | 16 MiB ([collect payload](collect-payload.md#limits))                    |
| Upload window | 10 minutes from the first acceptance of a payload that declares the blob |

Uploaded blobs that no accepted payload references are deleted after a grace period
([Retention](#retention-and-deletion)).

### Visitor cookie

`nunchi_vid` holds a visitor's secret 256-bit token (`w_…`), like the session token.

- The server issues it only to visitors who opt in to the research dataset
  (`PUT /v1/report/contribution` with `contribute: true`), and each opt-in renews it. It lives as
  long as the contribution's retention (30 days).
- Its value appears in no response body, log or bundle. Bundles and reports carry only the
  visitor id derived from it, `firstPartyId`: `v_` and the first 32 hex digits of the token's
  SHA-256. The id cannot be turned back into the token, so an id read from a bundle or a report
  withdraws and deletes nothing.
- The session of a request that carries the cookie records its visitor id; so does an opt-in,
  with the id it issues, before the one reseal it causes. The session's `storage.persistence-audit`
  server record is `{firstPartyId, otherFirstPartyIds?}`:
  - `firstPartyId` is the id recorded last, the one the browser held when the session ended;
  - `otherFirstPartyIds` lists the other ids the session saw, each once, in the order they first
    appeared (after an opt-out and a new opt-in, for example).

  A session records at most 16 ids; later ones are not. A session that saw neither the cookie
  nor an opt-in has no such record. An opt-in that fails is taken back, its id included, while
  the bundle is unchanged.
- The server files every session contributed under a visitor cookie by that id. A contribution
  outlives its session cookie, so the visitor cookie is what reaches it later
  ([demo API](demo-api.md)):
  - The storage state lists those sessions as `earlierContributions`.
  - Opting out withdraws the session's contribution and every earlier one at once. A withdrawn
    session leaves the research dataset, the statistics and the anomaly list immediately. Its data
    goes at the end of its visit's hour.
  - When that hour is over, an earlier session is deleted within the request. The current session
    is deleted by the next retention sweep; until then the answer shows it, with `retainUntil` at
    the end of its hour.
  - The cookie is cleared last, so no contribution is left without a handle.
  - `DELETE /v1/report` deletes them all at once and clears both cookies.
  - Both work with the visitor cookie alone. An opt-out answers `404` only when neither cookie
    reaches anything.

### Cross-origin requests

The collection and demo APIs answer credentialed requests from an allowlist of exact origins. An
origin that is not listed gets no CORS headers.

**Collection endpoints** (`/session`, `/plan`, `/collect`, `/blobs/{sha256}` and `/conn`):

| Answers to a listed origin | Headers                                                                                                                                                                                                                                                        |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every answer               | `Access-Control-Allow-Origin` with that origin (never `*`), `Access-Control-Allow-Credentials: true`, `Vary: Origin`.                                                                                                                                          |
| Preflights                 | Also `Access-Control-Allow-Methods: GET, POST, PUT, OPTIONS`, `Access-Control-Allow-Headers: Content-Type, Content-Encoding, Nunchi-Sid, Nunchi-Nonce` (the last two for a [blob upload](#blob-uploads) without the cookie) and `Access-Control-Max-Age: 600`. |
| Other answers              | Also `Access-Control-Expose-Headers: Retry-After`, so a page can wait as long as a `429` or `503` asks.                                                                                                                                                        |

What proves a payload or an upload is its nonce or the session cookie, so these endpoints do not
require `Content-Type: application/json`. They look at `Origin`, which browsers send with every
such request, in two cases:

- `POST /session` sets the session cookie, and a page of another site could use that to replace the
  visitor's session. From an `Origin` that is neither listed nor the API's own, it is answered
  `403 origin-not-allowed` and sets no cookie. Without an `Origin` it is answered as usual.
- The late payload of a nonce that the server closed needs a listed `Origin` as well as the cookie
  ([Nonces](#nonces)): bundles name that nonce. No page of another site can read any other
  nonce. Whoever sees the visitor's DNS or TURN traffic can, while it is open: the resolver probe's
  host name and the TURN user name carry it ([deduplication](dedup.md#probe-parameters)). With the
  session's public `sid`, such an observer could add a payload to the visit.

**Demo API**: the headers of [cross-origin use](demo-api.md#cross-origin-use-csrf-and-csp). `PUT`,
`POST` and `DELETE` require an allowed `Origin` and `Content-Type: application/json`.

**Admin listener**: answers no cross-origin requests, with one exception. `-stats-origins` (a
comma-separated list of exact origins, empty by default) lets the pages of those origins read
`GET /v1/stats`, for a dashboard on another origin. The statistics are k-anonymous aggregates and
name no session. Nothing else of the listener opens to those pages: `/v1/anomalies` lists sessions,
and `/admin/v1/*` holds bundles.

The page sends a bearer token in `Authorization` and no credentials (`fetch(…, { credentials:
'omit' })`, or the default `same-origin`): with `include`, the browser drops the answer, since the
server sends no `Access-Control-Allow-Credentials`. The token to give a page is the stats token
(`-stats-token-file`, or `NUNCHI_STATS_TOKEN`; none by default), which reads `GET` and `HEAD
/v1/stats` and nothing else on the listener: whoever takes it from the page exports no bundle and
writes nothing. The admin token reads the statistics too, and everything else. So the server does
not start with `-stats-origins` unless the listener has one of the two tokens: on a loopback
listener without an admin token, a page of a listed origin still needs the stats token, while
requests without `Origin` go on needing none. Nor does it start with `-stats-origins` and
`-admin-client-ca`: a page sends no client certificate to another origin in this mode, and its
preflight, which never carries one, would fail in the TLS handshake. Chrome asks the user before a
page on a public address reads a loopback listener (Local Network Access): the dashboard's user
has to allow it.

| Answers to a listed origin, for `GET /v1/stats`             | Headers                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every answer past the `Host` check                          | `Access-Control-Allow-Origin` with that origin (never `*`), `Vary: Origin`. No `Access-Control-Allow-Credentials`: the page sends no cookies.                                                                                                                    |
| Preflights (`Access-Control-Request-Method: GET` or `HEAD`) | `204` with `Access-Control-Allow-Methods: GET, HEAD`, `Access-Control-Allow-Headers: Authorization`, `Access-Control-Max-Age: 600`, and `Access-Control-Allow-Private-Network: true` when the preflight asks for it (a public page reading a loopback listener). |
| Other answers                                               | Also `Access-Control-Expose-Headers: Retry-After`.                                                                                                                                                                                                               |

A listed origin stands in for nothing else: the request still needs a bearer token, and on a
loopback listener a loopback `Host` (`421 not-loopback` comes before the CORS headers). A preflight
carries no token, so the server answers it with the headers above and no data.

### Replay mode

`nunchi-server -replay` serves the replay harness and refuses to start unless every listener is on a
loopback address.

- A request with `X-Nunchi-Replay: 1` is accepted with its stored `sid` and `nonce`. It must come
  from a loopback client with a loopback `Host` and, when it carries `Origin`, a loopback origin.
- A replayed blob upload proves its session like any other upload, and skips the per-session
  upload rate limit and the upload window: a replay sends again what the window let in. A refused
  one marks its blob `rejected` whatever proves it, as the original did. A replayed upload reseals
  the bundle before it is answered.
- A replayed payload also carries `X-Nunchi-Received-At` (RFC 3339; `400 bad-replay` without it),
  which becomes the segment's `receivedAt` and, for a new session, the bundle's `createdAt`. A
  replayed upload needs no time. The session's retention, and the bundle's `retainUntil`, count
  from the replay, so a bundle recorded long ago is not deleted as soon as it is rebuilt.
- A replay therefore rebuilds the bundle's client part byte for byte: the `client/` files,
  `segments` and `missingBlobs`. For an entry `rejected`, the harness sends an upload that the
  server refuses, such as one byte longer than declared.
- The replaying connection is not evidence: a replayed request binds no connection. The network
  part comes from replaying the captures through the parsers ([evidence bundle](evidence-bundle.md)),
  not from the harness.
- Without replay mode the header is answered with `403`.

## HTTP/3, probes and pages

What this section describes is off by default. Flags that cannot work together stop the server at
start: an address that cannot be bound, a probe without an address that browsers can reach, a
certificate that does not cover the probe hosts.

**Failure.** When a listener or a probe ends while the server runs, the whole server stops, with an
error that names it. A server that went on without a probe would make bundles that look like those
of browsers that did not answer it. Starting the server again is up to what runs it.

### HTTP/3

With an HTTP/3 listener, every public endpoint is served over HTTP/3 as well. A request goes through
what one over TCP goes through: sessions, origins, rates, turns and limits.

Most of what tells clients apart by their network, the TLS handshake, HTTP/2 and TCP, only a
connection over TCP shows. So the server has every session get one first, whatever its browser
remembers of the server:

- The page, its assets and everything else outside the API say nothing of HTTP/3.
- The answer to an API request of a session that has a connection over TCP bound to it offers
  HTTP/3 for ten minutes (`Alt-Svc: h3=":<port>"; ma=600`). An API request that comes over TCP for a
  session that has none binds its own, whichever request it is, unless the session takes no more
  connections.
- The answer to an API request of a session that has none takes the offer back (`Alt-Svc: clear`).
  When the request came over HTTP/3, its connection ends as well, once it is answered like any
  other. So the browser's next request comes over TCP, and is bound.
- So does the answer to `DELETE /v1/report`: the visitor's next session starts over TCP.

The report of a visit that came over HTTP/3 alone all the same, from a client that knows nothing
else, says so in place of these values.

- A client proves its address with a QUIC Retry before the server does anything else for it. So a
  connection that counts for a prefix came from there, and the server sends a forged source less
  than it was sent.
- Requests in 0-RTT data are not accepted: whoever recorded a client's flight could send it again.
- The capture of a connection is its first flight, `quic-initial` in the
  [evidence bundle](evidence-bundle.md#records). One whose ClientHello is not the one that the
  handshake was made with, as far as the server can tell, is kept as one that is not complete, and
  has no `ja4Quic`. The server compares what its TLS library tells of the handshake's ClientHello,
  which has all that `ja4Quic` is made of. The values of the transport parameters and of the key
  shares are not in it: a client with a QUIC stack of its own can have others recorded than it
  used, as it can use any. Request heads over HTTP/3 are not captured.
- The client's HTTP/3 SETTINGS are captured too, `h3-settings`: the start of its control stream,
  in wire order, with the settings that quic-go keeps in a map or drops (the order,
  `SETTINGS_MAX_FIELD_SECTION_SIZE`, GREASE). The server opens the client's first 24 datagrams of
  the connection, with the keys that its TLS library gives to its key log, on a copy, and keeps the
  control stream's first frame and nothing else of them. It forgets the keys once it has the frame,
  10 s after the connection was made, or when the connection ends. A server whose TLS
  configuration has a key log of its own still writes every line to it. A client whose control
  stream comes after those 24 datagrams, as when it sends a large request body and loses the
  packet with its SETTINGS, has none captured, and nothing says so. The capture is stored apart
  from the requests, so it can come once a session bound the connection: a session whose visitor
  contributes counts it then among what its network keeps, and without room it is not stored and
  counts in the connection's `dropped`. A capture that comes at the very moment its connection is
  bound can go uncounted, about 4 KB at most: the binding counted the captures before it, and the
  capture saw no session yet.

### Probes

The server runs the active probes that its operator turns on, and its plans carry their parameters
([deduplication](dedup.md#probe-parameters)). What they record is evidence of the session whose page
nonce came with it ([Nonces](#nonces)).

| Probe          | Service                                                         | What one prefix may ask of it by default                                                                                                                                     |
| -------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| STUN/TURN      | UDP; TCP and TLS when turned on. TURN refuses every allocation. | 12,000 datagrams or messages a minute; others are dropped. Over TCP or TLS, 64 connections at once.                                                                          |
| Resolver probe | Authoritative DNS, UDP and TCP                                  | 6,000 whole answers over UDP a minute; then truncated ones, which send a resolver to TCP: 16 connections at once and 24,000 queries a minute there, whatever comes over UDP. |
| CSS probes     | `/cp/`                                                          | The rate of probe resources ([Collection API](#collection-api)).                                                                                                             |

- TURN over TCP and TLS takes 1,024 connections in all. Once its allocation is refused, a
  connection ends: the probe closes its side at once, and the whole connection 2 s later at the
  latest. Otherwise one is closed after 10 s without a message, after a minute, or at the first byte
  that cannot start a STUN message (ChannelData, a TLS record on the TCP port, a plain request).
  Its records count for no NAT mapping, which UDP alone tells.
- The DNS server answers for its zone alone and asks no other. Over UDP an answer is at most three
  times as long as its query: the one for a probe name, the word that there is nothing with how long
  that holds, and up to four addresses of another name. What else is longer than its query is
  truncated, so a resolver asks for it over TCP.
- A UDP source is not proven. A flood with the forged addresses of a prefix uses up the prefix's
  share of a probe for the minute. That costs evidence: STUN's and HTTP/3's of its own visitors or,
  for the prefix of a resolver that does not go on over TCP, the resolver's of whoever uses it. It
  costs no access, as long as the page's own host is no name of the probe zone.
- **Probe hosts.** The names `*.r.<zone>` serve the one resource of the resolver probe; every other
  path there is `404`. A request for another host that comes on a connection to a probe host gets
  `421`, and the browser sends it again on another connection. The TLS server name of such a
  connection holds a page nonce, so nothing of the connection is recorded: no deletion of the
  visit would reach it. What the probe saw of the request is evidence of the visit.

### Pages

The server can serve a static site, such as the demo page, on the API's origin. The API's paths come
first. The allowlist of origins ([Cross-origin requests](#cross-origin-requests)) has to list that
origin, since the demo API's state-changing requests and late payloads need it. The server does not
start with an entry that no browser sends as an `Origin`, such as one with a path or a final slash.

## Admin API

The analysis worker and the operator use a separate listener, which is off by default:

- On a loopback address it answers only requests whose `Host` is `localhost` or a loopback address
  (`421 not-loopback` otherwise) and, when they carry `Origin`, from a loopback origin
  (`403 cross-origin`), or from a `-stats-origins` origin reading `GET /v1/stats`
  ([Cross-origin requests](#cross-origin-requests)). A web page that rebinds its own name to
  `127.0.0.1` sends that name, so DNS rebinding cannot reach the listener. A bearer token is optional there. A single sign-on proxy in
  front of it must send a loopback `Host`.
- On any other address the server refuses to start unless it has TLS and client authentication:
  mutual TLS, or a bearer token. The token is compared in constant time and comes from a file or
  the environment, never from the repository.
- The public listener never serves these routes.
- The listener is there before the server is ready. While the server waits for Redis at its start
  (`-redis-wait`), every request that the rules above let through gets `503 starting` with
  `Retry-After: 1`: the analysis worker finds the server at its address, and asks again.

| Method and path                                                 | Answer                                                                                                                                                                                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /admin/v1/analysis/pending?after=&limit=&wait=`            | `200 {items: [{sid, manifest, inputs, sealedAt, network}], next}`, oldest seal first; `400` for a malformed cursor. `limit` is 1 to 1000 (default 100). `wait` (0 to 30 s) long-polls while there is no item after the cursor. |
| `GET /admin/v1/bundles/{sid}?maxBytes=`                         | `200`: the bundle as a deterministic tar, with headers `Nunchi-Manifest` (manifest digest) and `Nunchi-Analysis-Inputs`; `404`; `413 bundle-too-large` ([below](#exporting-a-bundle)); `400` for a bad `maxBytes`.             |
| `PUT /admin/v1/bundles/{sid}/derived?basedOn=<manifest digest>` | `multipart/form-data`, one part per file named by its path (below). `200 {manifest}`, `400`, `404`, `409` (the bundle changed: export again), `413`, `422`.                                                                    |
| `GET /admin/v1/bundles?after=&limit=&wait=`                     | The bundle feed: `200 {items: [{seq, sid, type, manifest, contributes, at}], next}`; `400` for a malformed cursor, `410` for an expired one.                                                                                   |
| `PUT /admin/v1/stats`                                           | A report-statistics document (`schemas/report-stats.schema.json`): `204`; `400`.                                                                                                                                               |
| `GET /v1/stats`, `GET /v1/anomalies`                            | The operator endpoints of [demo-api.md](demo-api.md), served here only.                                                                                                                                                        |

### Pending analysis

- A session's _analysis inputs_ are the files the worker reads (every `client/` file,
  `network/signals.jsonl`, `network/css-probes.jsonl`, `network/dropped.json` and
  `derived/network.json`) and the manifest `segments`.
- Their digest is the SHA-256 of the canonical JSON `{"files": [[path, sha256], ...], "segments":
  [...]}`, with files sorted by path. When the manifest has `missingBlobs`, the JSON holds them
  too, as `"missingBlobs"`: a blob that arrives, or a reason that changes, is new input.
- A session is pending while its bundle has no analysis of its current inputs. Sealing the worker's
  documents changes neither, so it never puts the session back on the list.
- The seal at `POST /session` holds no payload yet (`segments` is empty). It is listed like any
  other, but the worker waits 15 minutes before it analyses such a bundle: a report that shows an
  analysis made without the payload looks complete, and the page would stop polling. The payload is
  new input, and the worker analyses that at once.
- `next` is an opaque cursor: pass it as `after` to list the sessions sealed after those. A bundle
  that the worker cannot analyse stays on the list, and the cursor passes it, so that nobody who
  sends many of them hides newer bundles. A session that is sealed again comes after the cursor
  again. A worker that gets an empty page starts over without `after` about once a minute, to try
  again what it passed.
- `network` tags the network that started the session: the same 16 hex digits for every session
  of one client prefix (a /24 or /48, as the limits count it), so that a worker can take the
  networks in turn and one that opens many sessions holds up its own. It is a keyed digest of the
  prefix, and the server draws the key when it starts and keeps it nowhere. So the tag tells nobody
  the address, another server process gives the network another tag, and so does this one after a
  restart. A session that has no prefix on record has no `network`. The tag is in no bundle,
  document or log.
- Within one server process, no bundle ever appears behind a cursor that was given. With several
  processes on one backend whose clocks differ, one that the slower clock dated may. A worker finds
  it when it starts over.

### Exporting a bundle

- Visitors decide how large a bundle is: no session limit counts uploaded blobs. So a client that
  exports bundles on its own says with `maxBytes`, a positive integer, how much it takes. The server
  adds up the sizes in the manifest, those of the files and of `manifest.json` itself, and answers
  `413 bundle-too-large` when the sum is larger, before it reads any of the files. The tar adds a
  header and padding to each file.
- The server reads one file at a time, and checks it against its digest before it sends it.
- A bundle with a file that is missing is a `500`. A file that turns out to be damaged or gone after
  the answer began ends the connection before the end of the answer, and a client must not take what
  came until then for a bundle.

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

The parts of one upload, sealed and unsealed, may hold 32 MiB together: one session's analysis
([evidence bundle](evidence-bundle.md#limits-on-bundle-files), "One analysis"). The multipart
framing around them comes on top. An upload whose parts hold more is `413 too-large`.

New evidence (a payload, a blob, a refused upload, a connection, a CSS probe load or an observation
that a budget refused) retires the analysis:

- the next seal leaves its parts out, and the session is pending again;
- the demo report keeps showing the retired layers until the next analysis.

### Bundle feed

The feed is for whoever follows the research dataset, so it names only the sessions whose visitor
opted in, now or before. A session's items begin with its opt-in and end with its deletion; a visit
that never opted in, as most do not, has none. A reader that builds its index from the feed's start
misses no contributed session that way. The feed holds a few items for each session that counts
against what its network keeps (_Contributions_ in [Collection API](#collection-api)), instead of
three for every visit. An opt-in after an opt-out counts the four items that the two make
(2 KiB), so a visitor who changes their mind again and again runs into the same share.

- Each seal appends `type: "sealed"` with the new `manifest`.
- A change of the research contribution appends `type: "contribution"`.
- A deletion appends `type: "deleted"` with `manifest: null`, a tombstone.
- `contributes` is the session's opt-in at that moment. `seq` increases strictly, and `next` is an
  opaque cursor to pass as `after`.
- Items are kept for 32 days; an older cursor gets `410`, and the worker then rebuilds its index
  from the start. So does a cursor from before the server's state was lost, for example by a
  restart with in-memory state: `seq` starts again then.

### Statistics and anomalies

- Version 1 serves precomputed statistics only. After each UTC day closes, the worker uploads the
  latest complete 30-day window for each fingerprint, at `minCount` 10.
- The server keeps each document by window, fingerprint and `minCount`. It answers `GET /v1/stats`
  only for a stored key: by default the newest window for `browserFP`. Before the worker's first
  upload, that default request answers `404` with code `no-stats`, an empty state. A request that
  names a window or a `minCount` that is not stored is `400`.
- `GET /v1/anomalies` filters, sorts and pages the stored anomaly items, with no rule logic on the
  server. By default it lists only sessions whose visitor opted in to the dataset. A deployment that
  asks for consent on its own site may list every session it still keeps.

## Retention and deletion

- **Retention.** A visit's data is kept for one hour by default, long enough for the report and a
  re-visit test. Once the visitor opts in, it is kept for 30 days, as it was when its hour ended
  (_Session limits_ in [Collection API](#collection-api)). Opting out brings it back to
  the visit's hour, or ends it at once when that hour is over. Lab and synthetic data are kept for
  30 days. All of these are deployment settings.
- **Lifetimes.** Everything a bundle is built from lives until the session's retention ends:
  segments, bound connections with their captures, and probe observations, whatever order an
  opt-in and the other writes land in. A reseal therefore never finds earlier evidence expired. A
  reseal that would hold fewer segments, client or network files, or observations than the bundle
  it replaces fails, and the previous bundle stays.
- **Deletion.** The retention sweep (every minute by default) deletes a session whose retention
  has ended; `DELETE /v1/report` deletes at once. Either removes everything the server keeps about
  the session:
  - the session, its token and its nonces;
  - payload claims, probe observations and what the session collected (the state of its plans);
  - the analysis and any re-visit test. The sweep leaves the test's id for its 24 hours
    ([410](demo-api.md#get-v1revisit-teststestidresult));
  - the bundle pointer and the index entry;
  - connections that no other session uses.

  A server whose memory is full refuses new visits, but still deletes: that is what gives it room. One
  session that cannot be deleted does not hold up the sweep of the others, and is tried again.

  Redis's append-only file, where it has one, still holds what was deleted until Redis writes the
  file anew. The server has it do so every ten minutes, so what is deleted is gone from there within
  about a quarter of an hour. The raw files of the evidence go with the next blob collection (below),
  within about 70 minutes. An analysis worker that copies its dataset index to ClickHouse or
  PostgreSQL deletes the session there when it reads the feed item, normally within seconds, and
  what that leaves on their disks is said in the
  [worker's documentation](../../analysis/docs/worker.md#copies-in-clickhouse-and-postgresql).

  Evidence that no bundle holds yet, such as the observations of a nonce still in its probe
  window, goes with the session.

  Each deletion of a session that the bundle feed names appends one `deleted` item to it. When all
  else is gone, the session's tokens go, and its place in the list of the visitor cookie: until
  then the visitor's cookies reach what is left. A deletion that cannot remove the index entry
  fails (`5xx`), however often the visitor asks for it, and the sweep tries again: the raw files
  stay for as long as the entry is there. When only the item cannot be appended, as in a server
  whose memory is full, the visit is deleted all the same, and the sweep appends the item later.

  A session that cannot be deleted keeps none of the others that `DELETE /v1/report` or an opt-out
  reaches. The answer is then a `5xx`, which leaves the cookies as they are.

  The answer to `DELETE /v1/report` ends the connection that it came on (`Connection: close` over
  HTTP/1.1, `GOAWAY` over HTTP/3; over HTTP/2 the server closes it a moment after the answer, since
  some browsers drop what they have not read yet at a `GOAWAY`), and takes back the offer of HTTP/3. The answer to any
  request whose connection cannot be bound to its session because the connection's record is gone,
  with a deletion or with the ten minutes that a record waits for a session, ends its connection as
  well. What was deleted never comes back, so the evidence of the visitor's next session comes from
  a new connection. A connection that another session still uses keeps its record and goes on.
- **Blob collection.** Blobs are content-addressed and shared between bundles. A collection keeps:
  - the files of every live bundle and of its analysis;
  - what a reseal of a live session reads (segment chunks, uploads, connection captures). A session
    is live from its start, before its first bundle, and a seal that failed after its payload was
    stored is tried again by the reseal sweep;
  - every bundle that the server's on-disk index names whose retention has not ended.

  It deletes the other blobs once they were last stored more than a grace period ago (one hour by
  default), and what a server that died left of a blob that it was storing, once that is as old.
  Storing existing content again refreshes its time, so a blob a new bundle reuses
  survives. Nothing is collected until the server's correlation state is older than the grace
  period, so a restart with in-memory state loses no kept bundle.
- **Ordering.** A deletion wins against writes that were in flight. A payload whose session was
  deleted while it was on its way is not stored (`404 no-session`), and nothing recreates a deleted
  session's bundle. A deletion that fails half-way (a `5xx`) has begun nonetheless: nothing more
  is stored for the session, and the next sweep, `DELETE /v1/report` or `POST /session` with its
  cookie deletes the rest. When `POST /session` cannot, it answers with a new session all the same,
  whose cookie reaches what is left. The sweep reads a session's retention again just before it deletes, so an
  opt-in that lands meanwhile keeps the session.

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
as `nonce-reused` or `bundle-changed` that clients may key on; `detail` is for people. A `429` and
a `503` carry `Retry-After` in seconds.
