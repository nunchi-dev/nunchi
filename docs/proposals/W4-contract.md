# W4 contract proposal: server probes

Track W4 (STUN/TURN, authoritative DNS, CSS-only and QUIC probes) needs the contract changes below.
None of them is applied by the W4 pull requests; the main session owns `registry/` structure,
`schemas/`, `docs/specs/`, generated code, `.github/` and the root configuration. W4 updates its own
registry entries in its implementing pull requests once #8 and #10 are on `main`.

| #   | File or area                          | Change                                                                       | Status                                  |
| --- | ------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------- |
| 1   | `go.work`, CI Go version              | Minimum Go 1.26, CI on `1.26.x` and `stable`                                 | done (#13)                              |
| 2   | `docs/specs/evidence-bundle.md`       | `network/css-probes.jsonl`; probe line formats; parsed records of W4 signals | proposal                                |
| 3   | `docs/specs/probes.md` (new)          | Page nonce in probe names, URLs and TURN usernames; credentials              | proposal                                |
| 4   | `schemas/collection-plan.schema.json` | Optional `probes` object (ICE servers, probe URLs for the page nonce)        | W1, #44                                 |
| 5   | `registry/signals.yaml`               | Raw fields, params and derived values for N5, N8, C6, M6                     | raw docs for N5, N8, M6 here; C6 in #20 |
| 6   | Track scope                           | `server/internal/probe`, `server/cmd/nunchi-probes` owned by W4              | approved                                |
| 7   | `.gitattributes`                      | `packages/css-probes/generated/** linguist-generated=true`                   | proposal                                |

## Integration with W3 (store.Recorder)

The probes are W3 modules (`server/cmd/nunchi-server/modules.go` on W3's branch) and record only
through `store.Recorder`. Each package exports a constructor taking the recorder and implements
`Name`, `Run(ctx)` (own listeners) and/or `RegisterRoutes(*http.ServeMux)`; `Serve` variants take
bound sockets for tests and for hosts that bind them early.

| Package    | Constructor                                                                 | Runner (`Run`)   | Routes (`RegisterRoutes`)                        | Records                                                                                   |
| ---------- | --------------------------------------------------------------------------- | ---------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `stun`     | `stun.New(stun.Config{Instance, Listen, PublicIP, Secret}, rec)`            | UDP 3478 (+3479) | —                                                | `ObserveNonce`, kind `stun`, signal `media.ice`                                           |
| `dnsauth`  | `dnsauth.New(dnsauth.Config{Instance, Listen, Zone, A, AAAA, Static}, rec)` | UDP/TCP 53       | `GET /r.gif?t=<fetch tag>` on `*.r.<zone>` hosts | `ObserveNonce`, kind `dns`, signal `net.dns.resolver`; fetches carry the connection id    |
| `cssprobe` | `cssprobe.New(cssprobe.Config{Instance, Catalogs}, rec)`                    | —                | `/cp/`                                           | `ObserveNonce`, kind `css-probes`, signal `css.nojs-probes`, with the connection id       |
| `quiccap`  | `quiccap.New(quiccap.Config{Instance, Listen}, rec, tlsConf, handler)`      | UDP 443          | —                                                | `OpenConn` (transport `quic`), `AddCapture(store.CaptureQUICInitial)`, `store.WithConnID` |

- **Session join by page nonce.** The page nonce (`store.IssueNonce`, `n_` + 32 hex) travels in the
  TURN username, the resolver-probe DNS name and the CSS probe URLs, and the probes record with
  `ObserveNonce`. A fresh nonce per page also keeps resolver caches out of the way.
- **Admission (`ProbeNonce`).** Every module admits a nonce through `probe.Gate`, which asks the
  store's `ProbeNonce(ctx, nonce) (sid, ok, err)`: ok for a nonce issued less than the probe window
  ago (10 minutes, the TURN credential lifetime) that no payload has consumed, and for 10 s after
  the window ends or a payload consumes the nonce, so that records received before can still be
  written (see below). A nonce copied out of a bundle (consumed) or older than the window adds
  nothing. The gate caches verdicts for 5 s and bounds every store call to 1 s.
  `probe.MemoryRecorder` and `probe.DirRecorder` implement it.
- **Observation time and late records.** An observation's `at` is when the probe received the
  request (the STUN datagram, the DNS query, the HTTP request) on the server's clock, never when a
  worker or writer got to it. A payload can consume a nonce while records of requests that came
  before it still wait to be written: STUN holds requests up to 5 s for attribution and writes
  through a queue. Whether such a record is kept is the store's decision. Once the store has refused
  an observation because the nonce closed, the gate refuses on its own only observations made at or
  after that one, and still passes earlier ones on. W3's store accepts an observation for 10 s after
  the consumption (`store.LateObservationGrace`) when its `at` precedes the consumption, and its
  `ProbeNonce` resolves the consumed nonce during those 10 s. Against that store, the review's burst
  (100 visitors with 30 STUN records each, payloads 150 ms later, 3 ms writes) keeps all 3000
  records and refuses a record received after the payload
  (`TestEvidenceStoreKeepsRecordsMadeBeforeThePayload`). STUN warns when records that waited a
  second or more for a writer are refused because their nonce had closed.
- **Budgets.** One nonce adds at most a budget per module: `dnsauth` 48 queries and 96 KiB plus 8
  fetches and 32 KiB, `cssprobe` two loads per catalog bit plus 8 (2 KiB each), `stun` 128 records
  and 256 KiB. Fetches have a budget of their own because anyone who saw the probe name can send
  queries for it, while only the page can make the fetch. When the Recorder offers W3's `Allow`, the
  budget also holds across processes. DNS queries above 4096 bytes are ignored, and EDNS option
  values above 64 bytes are kept only in the raw query. Every page, and every call to the session
  endpoint, brings a new nonce, so all nonces of one session together also have a budget per module:
  `dnsauth` 512 queries and 1 MiB plus 64 fetches and 256 KiB, `cssprobe` 4096 and 4 MiB, `stun`
  2048 and 2 MiB (about 7.25 MiB of probe evidence in an hour of a session's activity; a page adds
  about 50 KB). A nonce's usage counts for the probe window, a session's for an hour after the last
  observation it recorded: a session that adds nothing through a module for an hour starts that
  module's budget again, and the store bounds what a session holds overall. The usage tables hold at
  most `MaxNonces` (262,144) and `MaxSessions` (65,536) entries, settings of each module. A full
  table drops the least recently used entry with budget left, and a spent entry only when every
  entry is spent, so a flood of throwaway sessions never locks new visitors out and cannot reset a
  spent budget while unspent entries are left; W3's `Allow` counters keep the record limits across
  evictions. W3's store is the backstop behind the budgets: it takes observations of at most 32 KiB,
  at most 1024 observations and 2 MiB per nonce (`store.ErrNonceFull`) and 8192 observations and
  8 MiB per session over the session's lifetime (`store.ErrSessionFull`). A nonce's budgets fit: 606
  records and 1,228 KiB with the 207-bit catalog, besides the refusal marks, at most one from each
  name server, under 1 KiB and outside the budgets (see Exposure). A session's budgets (6720 records
  and 7.25 MiB) come back every hour, so a session that keeps probing for longer reaches the store's
  cap, and the store refuses what it adds from then on.
- **Record size.** The store takes at most 32 KiB per observation (`probe.MaxObservationBytes`,
  equal to the store's limit). The gate drops a larger one before any budget or store call and
  warns. No request makes one, because the modules bound what a client chooses: `stun` reads
  datagrams of at most 1600 bytes (a record is under 12 KiB); a DNS query is at most 4096 bytes and
  its record lists the first 32 EDNS options, with the total in `edns.optionCount` (under 16 KiB); a
  fetch record keeps 512 JSON bytes of the Host header, 512 of the request path (not its query,
  which holds the fetch tag) and 1024 of the User-Agent (under 3 KiB); a CSS probe record keeps 512
  of the path and 1024 of each recorded header (under 16 KiB). A record that cut a value names it in
  `cut` (`{"<member>": {"size", "sha256"}}`, the size and SHA-256 of the whole value; members
  `path`, `host`, `userAgent`, `headers.<name>`), so records still compare on it
  (`probe.CutString`).
- **Bundle files.** Every JSON file of a bundle nests at most 64 levels and holds at most 64 MiB
  (#49). No W4 member holds JSON that a client chose, so the depth is fixed by the Go types: lines
  of `dns.jsonl` nest at most 6 levels (a query's `edns.options[].ecs`), `stun.jsonl` 3 and
  `css-probes.jsonl` 4; in `network/signals.jsonl` the raw of `net.dns.resolver` nests 8 and that of
  `net.http3.quic` 9, and a capture meta in `network/connections.jsonl` 8. A line holds one record
  (sizes above) and an envelope of at most 216 bytes. The module budgets bound a session's files
  only per hour: the `Allow` counters count per aligned hour and the usage tables per process, and a
  table that evicts an entry forgets its bytes. A visitor's session is kept for an hour, and for 30
  days once the visitor contributes, so the bound for a whole session is the store's cap of 8192
  observations and 8 MiB over the session's lifetime (`store.ErrSessionFull`), which #49 makes a
  duty of the capture server. With it, a session's `dns.jsonl`, `stun.jsonl` and `css-probes.jsonl`
  hold at most about 10 MiB together, and the W4 raws of its `signals.jsonl`, which copy all three
  kinds, about 8 MiB plus 4 MiB of QUIC metas (128 connections of 32 KiB) and `resolverNetworks`,
  about 200 B per query network (at most one per recorded query, so up to about 2 MiB), with one
  `sources` list. Without that cap, an hour of budgets is 7.25 MiB of records, and up to about
  80 MiB when a flood of sessions evicts the usage entries (records of the largest sizes, counted by
  `Allow`).
- **Availability.** `dnsauth` answers names that need no store lookup at once and probe names from
  16 workers (a full queue drops the query; the resolver retries), caps TCP/53 at 128 connections and
  retries transient read and Accept errors with backoff. STUN records through a bounded queue, so
  its loop never waits for the store. The QUIC flow table and the STUN attribution tables evict
  their oldest entries instead of refusing new ones and cap the entries of one client network (an
  IPv4 /24 or an IPv6 /64). quiccap pins the first flight of every connection quic-go creates
  (`quic.Transport.ConnContext`), so a flood cannot evict it before the front server claims it,
  and while its tables are half full it has quic-go verify new clients with a Retry
  (`VerifySourceAddress`), so spoofed sources get no connection; a client's answer to a Retry starts
  a flow of its own. One nonce authenticates from at most 16 STUN sources, so one TURN credential
  cannot flush visitors' attribution entries.
- **Channels.** Each probe channel carries the nonce with its own proof, so a value seen on one
  channel is useless on another: the DNS name carries the DNS tag, the query of its fetch the fetch
  tag, the `/cp/` path the CSS tag (`probe.Tag`, keyed by `probe.ChannelKey` of the probe secret),
  and the TURN username is covered by the TURN credential, a MAC over it. The DNS name and the TURN
  username travel in plaintext; the fetch and the CSS path only inside HTTPS. Names and paths
  without a valid tag are refused before any store lookup.
- **Exposure.** The DNS name reaches the visitor's resolver and anyone who sees plaintext DNS,
  between the visitor and its resolver or between the resolver and the name servers. Until the
  payload consumes the nonce, and within the window, such an observer can send queries for the name,
  so DNS observations are not authenticated. It cannot make the fetch, whose tag travels inside
  HTTPS, use up the fetch budget, or add CSS or STUN records. The TURN NONCE is bound to the client
  address it was sent to, so an authenticated Allocate seen on the wire and replayed from another
  address gets 438 Stale Nonce and adds nothing (see TURN credentials below). `ClaimPayload` with
  `requireIssued` rejects a nonce presented with another session id, so a leaked nonce cannot be
  claimed first; keep `requireIssued` on wherever probes run.

  Every `dns` record carries `seq`, its place from 1 among the nonce's DNS observations (queries and
  fetches) in the order the evidence store took them, and a nonce's queries are recorded from at
  most 8 resolver networks (IPv4 /24, IPv6 /48); queries from further networks are answered but not
  recorded. The store keeps the numbering and the networks (`ObserveNonceSeries`, see Interfaces),
  so they are one for every instance, no restart and no query for another name resets them, and only
  queries the gate admits count; no probe process keeps either (review round 4).

  The analysis (W5's R11) groups the records by probe name, needs every name's `seq` to run from 1
  without gaps and a first query (`seq` 1) for every probe, counts the networks of one ASN as one
  operator (a network whose ASN is unknown counts on its own), and draws no conclusion about the
  resolver when the queries came from several operators, when a probe has a `refused` record (C
  below) or when the session's `network/dropped.json` counts `dns` records (the store's own limits,
  which refuse a mark too), nor about its country when their networks disagree on it. The bundle
  writer adds `resolverNetworks` and `sources` to the raw of `net.dns.resolver`: the ASN, AS
  organisation and country of every query network, looked up in one snapshot of the IP-intelligence
  databases that `sources` lists (`net.ip.intel`'s shape). The visitor report (W3) follows the same
  rule: in each of these three cases its `dns` value is `missing` with reason `unavailable` and a
  `detail` sentence. An ECS subnet is unauthenticated evidence: R11 does not read it, and a report
  that shows it, from the first query only, shows it as such. Names with extra leading labels share
  their nonce's `seq`, so a record of one leaves a gap in the probe's numbering and the analysis
  draws no conclusion. One of a service (`_8443._https.<probe name>`), which browsers themselves ask
  for when the URL names a port (RFC 9460), or of `_https.<probe name>` on the way to it, is recorded
  with the type `service-query`. Its `seq` numbers a series of its own, which takes queries from 8
  networks too. The analysis reads no such record, and `network/dropped.json` counts none that is
  refused.

  What an observer can do to the DNS records, and what comes of it (review round 5):
  - **A. Add.** Its queries are recorded, usually after the visitor's, with the observer's resolver
    network and ECS, while the budgets and the 8 networks last. Queries from several operators leave
    R11 without a conclusion; queries from the resolver's own operator change nothing.
  - **B. Race.** With a UDP source address forged inside the resolver's own /24 or /48, an observer
    can be first, with `seq` 1 and any ECS. The network, ASN and country are still the resolver's,
    so R11, which does not read ECS, concludes about the right operator.
  - **C. Suppress.** An observer that learns the name before the resolver's query reaches a name
    server, such as one between the visitor and its resolver, can first use up the query budget of
    the nonce or of the session, or fill the 8 networks, with queries that look like one operator's
    (forged source addresses suffice). The resolver's queries are then answered but not recorded. A
    query that goes unrecorded, over a budget, from a ninth network or because the store failed,
    leaves a `dns` record of type `refused` with the probe's host name and the instance. So does a
    query whose nonce the store fails to judge, which is answered SERVFAIL so that the resolver asks
    again. Each name server marks a nonce once, outside the budgets. A mark the store does not take
    is tried six times over about 30 s, with pauses of at most 8 s so that a try meets the store's
    grace for late records, or until the nonce takes no more evidence, and then given up, so that
    the next query to go unrecorded marks the nonce anew. R11 and the report conclude nothing about
    a probe that has one.

  So an observer can withhold a conclusion about the resolver, but not turn it. The marks do not
  reach four cases. A flood that keeps every DNS worker busy drops queries before they are admitted
  or marked; the resolver retries. A store that fails for longer than a mark's tries takes no mark
  unless another query goes unrecorded later. While the store fails, a name server also loses the
  marks that wait for another try when it stops, and those beyond the 4096 that may wait. And
  whoever controls the path from the resolver to the name servers, and so can drop or replace its
  packets, can make the records show any resolver: plain DNS does not tell.
- **Unattributed records.** STUN Binding requests that no authenticated TURN request claims within
  the hold window, and failed TURN authentications, are dropped (`stun.Server.Dropped` counts them):
  the recorder has no place for evidence without a session.
- **HTTP/3.** `quiccap.Server` serves the front server's handler over QUIC. The capture content is
  the reassembled ClientHello (the same bytes `store.CaptureTLSClientHello` holds for TCP, so W3's
  `netfp` derives `ja4Quic`, JA4 with protocol `q`), and the meta is `quiccap.Initial`. W3's handler binds
  the connection to the session of its requests (`BindConn`) as for TCP, and adds
  `Alt-Svc: h3=":443"` to TCP responses.
- **Interfaces.** The probes build on W3's `store` package. The gate tells a refused write by the
  store's error: `store.ErrNonceClosed` (the nonce's payload arrived, its probe window ended, which
  is `store.ErrObservationLate`, or its visit did) is a quiet refusal, and so are the store's limits
  (`store.ErrNonceFull`, `store.ErrSessionFull` and `store.ErrSeriesFull`), which the store counts
  in the bundle's `network/dropped.json`. Any other error is logged as a store failure, at most once
  in 10 s. `quiccap` drops a capture over a connection's limits (`store.ErrConnFull`) quietly.
  `dnsauth` also needs the store to number a nonce's DNS observations and count their resolver
  networks, `ObserveNonceSeries(ctx, nonce, obs, series, distinct, maxDistinct)`
  (`store.SeriesRecorder`; review round 4): in the step that stores an observation, the store writes
  its place in the series into the data as `seq` and takes it only while `distinct` is one of the
  series' first `maxDistinct` values. `dnsauth` refuses to start with a Recorder that is no
  `store.SeriesRecorder`. `probe.MemoryRecorder` implements both interfaces, and so does the lab's
  `DirRecorder`, with an advisory file lock per nonce and series that the probe processes share.

## 1. Go version (#13)

quic-go v0.60 and later, miekg/dns v1.1.73 and later and current `golang.org/x/{net,crypto,sys}`
declare `go 1.25.0` or later. #13 raised the minimum to Go 1.26 and tests `1.26.x` and `stable` in
CI; it is on `main`. The W4 branch merged it and moved the probe dependencies to current releases
(quic-go v0.66.0, miekg/dns v1.1.74, current `golang.org/x` modules), with `go.sum` regenerated by
`go mod tidy`. `pion/dtls` is an indirect dependency that `pion/stun` links in; it is held at
v3.1.16 or later because of GHSA-7c2r-jhm9-43vf (fixed in v3.1.13), although the probes never
perform a DTLS handshake. The lab image builds with `golang:1.26-alpine`.

## 2. Evidence bundle: probe lines and parsed records

Layout change in `docs/specs/evidence-bundle.md` (W3 writes each observation kind `K` to
`network/K.jsonl`):

```diff
   network/dns.jsonl             resolver probe observations
   network/stun.jsonl            STUN/TURN transactions
+  network/css-probes.jsonl      CSS-only probe loads (stylesheet and bit loads)
   network/rtt.jsonl             round-trip samples
```

Every line is a `store.Observation`: `{kind, signal, at, connId?, nonce?, data}`. `data.type`
distinguishes the records of one file; every record has `instance` (the probe process). Reference:
the Go types in `server/internal/{stun,dnsauth,cssprobe,quiccap}`.

| Kind         | `data.type`  | `data` fields                                                                                                                                                                                                                                                                                                                                                                       |
| ------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stun`       | `message`    | `transport`, `server` (probe address), `client` (source = mapped address), `method`, `methodCode`, `class`, `transactionId` (hex), `attributes` (types in wire order), `username`, `software`, `raw` (message, base64), `attribution` (`credential` or `source-address`)                                                                                                            |
| `stun`       | `turn-auth`  | `transport`, `server`, `client`, `method`, `username`, `realm`, `verdict`                                                                                                                                                                                                                                                                                                           |
| `dns`        | `query`      | `transport`, `resolver` (source address), `server`, `id`, `opcode`, `flags` {`rd`,`cd`,`ad`,`z`}, `qname` (as received, letter case kept), `qtype`, `qclass`, `edns` {`version`,`udpSize`,`do`,`flagBits`,`options` (the first 32) [{`code`,`size`,`data` (hex, values up to 64 bytes),`ecs`}],`optionCount` (when the query had more)} or null, `rcode` (answered), `raw` (base64) |
| `dns`        | `fetch`      | `host` (as received), `client`, `method`, `path`, `proto`, `tls`, `userAgent`, `cut` (values cut short); the observation carries `connId`                                                                                                                                                                                                                                           |
| `css-probes` | `stylesheet` | `catalog`, `version`, `path`, `client`, `proto`, `headers` (accept, accept-encoding, accept-language, purpose, sec-fetch-dest/mode/site, sec-purpose, user-agent, via), `cut` (values cut short); the observation carries `connId`                                                                                                                                                  |
| `css-probes` | `cutoff`     | as `stylesheet`: the page cut the loads off before they were over (issue #83); one that ingest made from the payload's `probes.cssCutOff` has `source: "payload"` and no request fields                                                                                                                                                                                             |
| `css-probes` | `hit`        | as `stylesheet`, plus `bit`                                                                                                                                                                                                                                                                                                                                                         |

QUIC first flights are captures, not observations: `store.CaptureQUICInitial` with the ClientHello
as content and `quiccap.Initial` as meta: `instance`, `version`, `dcid`, `datagrams` (base64, as
received; the raw evidence), `datagramSizes`, `packets` [{`datagram`,`type`,`length`,`pn`,
`pnLength`,`dcid`,`scid`,`tokenLength`,`frames`}], `complete`, `tlsExtensions`, `alpn`, `sni`,
`transportParametersExtension`, `transportParameters` [{`id` (hex string, `"0x2ab2"`), `value`
(hex), `name`, `int` (decimal string), `grease`}], and `omitted` when members were left out.
Identifiers and integer values are 62-bit, so they are strings: canonical JSON writes numbers as
doubles, exact only up to 2^53. A meta stays under 32 KiB of JSON: one over it leaves out `packets`,
and then `tlsExtensions`, `alpn`, `sni` and `transportParameters`, and lists them in `omitted`; all
of them are recomputable from `datagrams`. A browser's meta takes a few KiB, while a crafted first
flight made it more than 20 times the size of its datagrams (221 KiB for eight 1200-byte datagrams
of PING frames).

**Parsed records (`network/signals.jsonl`, #10).** The observation data is already parsed, so the
bundle writer can build the server-side `SignalResult` of each W4 signal without W4 code:
`{id, v, ctx: "server", ok: true, err: null, ms: 0, raw}` with

| Signal                     | `raw`                                                                                                                                                     |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `media.ice` (server side)  | `{"observations": [<data of every stun observation, in order>]}`                                                                                          |
| `net.dns.resolver`         | `{"observations": [<data of every dns observation, in order>], "resolverNetworks": [<one per resolver network>], "sources": [<IP-intelligence sources>]}` |
| `css.nojs-probes` (server) | `{"catalog", "version", "loads": [<data of every css-probes observation>]}`                                                                               |
| `net.http3.quic`           | `{"connections": [{"connId", "meta": <quiccap.Initial>}]}` (one per QUIC conn)                                                                            |

Derived values for `derived/network.json`, keyed by the registry `derived` names:

| Output       | Algorithm           | Implementation                                                                                                                                                                  |
| ------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `natMapping` | `nat-mapping-v1`    | `stun.ClassifyMapping(stun.MappingsFromRecords(stun.jsonl))`                                                                                                                    |
| `cssBits`    | `css-probe-bits-v2` | `cssprobe.DecodeCutOff(catalog, cssprobe.HitsFromRecords(css-probes.jsonl, …), cssprobe.CutOffFromRecords(css-probes.jsonl, …))`, for the catalog and version of the first load |
| `ja4Quic`    | `ja4-v1`            | W3's `netfp` (protocol `q`) over the `quic-initial` capture content                                                                                                             |

Both parsers accept whole observation lines or bare records (`probe.Data`).

## 3. New spec `docs/specs/probes.md`

Proposed content (implemented in `server/internal/probe` and `server/internal/stun`):

- **Nonce rules.** Probes accept nonces of lowercase letters and digits in groups joined by single
  underscores, at most 63 characters (`probe.ValidNonce`); `store.NewID("n")` produces them.
- **Channel tags.** `tag = base32(HMAC-SHA256(key, "nunchi-probe/<channel>/v1" 0x00 <nonce>)[:10])`
  in lowercase without padding (16 characters), channel `dns`, `fetch` or `css`, with
  `key = HMAC-SHA256(probe secret, "nunchi-probe channel key v1")`; the probe secret is the one that
  signs TURN credentials. Tags are checked in constant time and in any letter case.
- **Resolver probe.** `https://<nonce label>-<tag>.r.<zone>/r.gif?t=<fetch tag>` with the DNS tag in
  the name and the fetch tag in the query (`dnsauth.Server.ProbeURL`), where the nonce
  label is the nonce with `_` replaced by `-` (`probe.Label`; host names cannot contain `_`). A
  fetch whose query does not hold the fetch tag as its only `t` value gets 404 before any store
  lookup. The
  label is at most 63 characters (51 for `n_` + 32 hex). The name sits one label below `r.<zone>`,
  so a wildcard certificate for `*.r.<zone>` covers it; every page has its own
  nonce, so no cache-busting label is needed. The probe servers also answer and record names with
  extra leading labels, but a wildcard certificate does not cover those (plain-HTTP labs only). The
  authoritative server answers `r.<zone>` (an empty non-terminal) with NODATA so that resolvers
  minimising query names (RFC 9156) reach the full name, echoes ECS with scope 0, and accepts any
  letter case (0x20). The resource answers `Timing-Allow-Origin: *`.
- **CSS probe.** Stylesheet `<prefix><nonce>-<tag>/<version>/s.css` with the CSS tag; loads
  `<prefix><nonce>-<tag>/<version>/h/<bit>`, answered `204 No Content`, `Cache-Control: no-store`.
  A page that cut the loads off requests `<prefix><nonce>-<tag>/<version>/cutoff`, answered the
  same way and recorded as `cutoff` (issue #83). Its payload says so as well (`probes.cssCutOff`),
  and ingest records a `cutoff` of that version with `source: "payload"` under the payload's nonce,
  for a version the server serves.
  `<version>` is the catalog version in decimal digits without sign or leading zeros; any other
  spelling is answered 404 and not recorded. The prefix is `/cp/` under the collection API's base
  (`cssprobe.Config.Prefix`, for example `/api/cp/` when the API is served under `/api`). The
  stylesheet refers to its loads relative to itself and loads nothing else: no `@import`, no other
  origin, only images and fonts.
- **TURN credentials** (TURN REST API, compatible with coturn `use-auth-secret`):
  `username = "<expiry unix seconds>:<nonce>"`, `credential = base64(HMAC-SHA1(secret, username))`,
  realm `nunchi`, lifetime 10 minutes. Authenticated Allocates are recorded and refused with 486;
  the probe never relays. The NONCE of a 401 or 438 answer is a cookie for the client address it
  is sent to: 32 hex digits, a 4-byte expiry (10 minutes) and the first 12 bytes of an HMAC-SHA256,
  under a key each probe process draws at start, over the probe address, the client address and the
  expiry. A request whose NONCE is not a live cookie for its sender gets 438 Stale Nonce with a new
  one and is not recorded, so a client that changed address, or a probe that restarted, costs one
  more round trip. Test vector: secret `lab-turn-secret-0123456789abcdef`, username
  `1767225600:n_0190f3a27c417c3e9a513f0c2b8e4d17` → `NeGkgk1XW28TRn32g6d3LaW31Mg=`.
- **ICE servers** (`stun.ICEServers`): one entry with `stun:` URLs for every probe address and one
  with `turn:<addr>?transport=udp` URLs and the credentials, so every address records the page's
  mapped address. A server with TURN over TCP or TLS adds a third entry with the same credentials:
  `turn:<addr>?transport=tcp` and `turns:<host>:<port>?transport=tcp`, whose host is one that the
  TLS certificate names. Their records carry `transport` `tcp` or `tls`; NAT mapping counts UDP
  alone.
- **NAT mapping** needs two probe IPs; an alternate port on the first distinguishes address-dependent
  from address-and-port-dependent mapping. Binding requests without credentials are attributed to
  the page that authenticated from the same source at the same probe address within 15 s.

## 4. Collection plan: `probes`

The plan request already carries `sid` and `nonce`, so the plan answer can carry the probe
parameters for that page. Accepted by the main session; W1's payload and SDK contract pull request
(#44) defines the optional `probes` object and its formats (`docs/specs/dedup.md`, "Probe
parameters"), so the schema is not repeated here. It is present when the plan collects `media.ice`
or `net.dns.resolver`. The front server fills it from the W4 packages:

| Field                   | Value                                                                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iceServers`            | `stun.ICEServers(addrs, user, cred)` with `stun.Credentials(secret, nonce, now+10m)`                                                                |
| `resolverProbeUrl`      | `dnsauth.Server.ProbeURL(nonce)`: `https://<host><path>?t=<fetch tag>`, host from `ProbeHost(nonce)`, path `dnsauth.Config.FetchPath` (`/r.gif`)    |
| `cssProbeStylesheetUrl` | `cssprobe.Handler.PlanStylesheetPath(nonce, version)`: `cp/<nonce>-<tag>/<version>/s.css`, relative to the URL of the plan request, as #44 requires |

W2 passes `iceServers` unchanged to `RTCPeerConnection`, records `icecandidateerror` events (486
from TURN is expected) and loads `resolverProbeUrl`. The SDK never builds names or credentials
itself. No-JS pages and mail get the same URLs rendered by the server (`cssprobe.Handler.Snippet`).
The catalog's markup links the stylesheet once more, from the probe frame (an `<iframe srcdoc>`,
#20) that measures the scrollbar: `Snippet` replaces its `{{stylesheet}}` token with the stylesheet
URL escaped twice for HTML (`cssprobe.EmbedMarkup`, the package's `embedMarkup`), and the SDK does
the same with the URL it resolved from `cssProbeStylesheetUrl`. Where the frame does not load (mail
clients commonly drop frames), the decoder leaves the scrollbar measurement out. Once #44 is on
`main`, `stun.ICEServers` returns `contract.ICEServer`, which has the same JSON shape.

## 5. Registry entries (W4, after #8 and #10)

The entries are in `registry/signals.yaml`: N5, N8 and M6 with this pull request, C6 with #20. The
registry is authoritative; the sketch below is the original proposal (C6 has 207 bits since).
Status stays `planned` until W3 wires the modules into `nunchi-server`, then `implemented`.

```yaml
- id: net.http3.quic # N5
  params: { quicVersions: ["0x00000001", "0x6b3343cf"], firstFlightDatagrams: 8 }
  raw:
    - {
        name: connections,
        type: "object[]",
        description: "Per QUIC connection: connId and quiccap.Initial (protected datagrams, packets, transport parameters in wire order, ALPN, SNI)",
      }
  derived: # declared in this pull request
    - {
        name: ja4Quic,
        algo: ja4-v1,
        description: JA4 with protocol "q" over the ClientHello of the quic-initial capture,
      }
  notes: ClientHello bytes in the quic-initial capture. HTTP/3 SETTINGS in the h3-settings capture (version 2).

- id: net.dns.resolver # N8
  params: { probeLabel: r, answerTtlSeconds: 60, fetchPath: /r.gif }
  raw:
    - {
        name: observations,
        type: "object[]",
        description: "dns observation data: query (resolver, transport, qname as received, qtype, flags, EDNS with ECS, raw) and fetch (client, host, path)",
      }
    - {
        name: resolverNetworks,
        type: "object[]",
        description: "Per resolver network (/24, /48) of the queries, in order of first appearance: network, address, asn, asOrg, country",
      }
    - {
        name: sources,
        type: "object[]",
        description: "IP-intelligence sources (net.ip.intel's shape) of the one database snapshot that filled every resolverNetworks entry",
      }
  notes: Lines in network/dns.jsonl. DNSSEC validation probing is a follow-up.

- id: css.nojs-probes # C6
  params: { catalog: nunchi-css, catalogVersion: 1, bits: 205 }
  raw:
    - { name: catalog, type: string }
    - { name: version, type: integer }
    - {
        name: loads,
        type: "object[]",
        description: "css-probes observation data: stylesheet and hit (bit, path, client, proto, headers)",
      }
  derived:
    - {
        name: cssBits,
        algo: css-probe-bits-v2,
        description: "Bit string, controls, canary hits, preload verdict, condition values and the measurements that loaded more than one interval (unstable)",
      }
  defenses: [css-unconditional-preload]
  notes: Lines in network/css-probes.jsonl; catalog in packages/css-probes/generated.

- id: media.ice # M6, server side
  params:
    { realm: nunchi, credentialLifetimeSeconds: 600, attributionWindowSeconds: 15, relay: false }
  derived:
    - {
        name: natMapping,
        algo: nat-mapping-v1,
        description: "RFC 4787 mapping behaviour per transport and family",
      }
  notes: Server lines in network/stun.jsonl; the client part (candidates, icecandidateerror) is W2's raw.
```

`css-unconditional-preload` is a new defence id (the countermeasure proposed by the paper). The
registry raw list describes the client `SignalResult` for signals with a window context; the
server-side raw of `media.ice` and `css.nojs-probes` (item 2) may need a separate declaration in
the registry schema, which is the main session's call.

## 6. Scope

Approved: `server/internal/probe` (nonce labels, observation helpers, `MemoryRecorder` for tests,
`DirRecorder` for the lab) and `server/cmd/nunchi-probes` (the probe lab's binary; it refuses to
start without `-lab`) are W4's. `server/README.md` then needs rows for both.

## 7. `.gitattributes`

`packages/css-probes/generated/**` holds the generated catalog and decode vectors (checked by tests,
skipped by Biome through the existing `!**/generated` rule). Marking it `linguist-generated=true`
keeps it out of review diffs.

## Follow-ups (not in W4's first pull requests)

- Certificate for the resolver-probe names. HTTPS pages need `https://<nonce label>-<tag>.r.<zone>/r.gif?t=<fetch tag>`,
  so the front server needs a wildcard certificate for `*.r.<zone>`. ACME validates wildcard names
  only through DNS challenges (DNS-01 looks up TXT records at `_acme-challenge.r.<zone>`), and
  `dnsauth` serves no TXT records. A CNAME (`Config.CNAME`, `-dns-cname`) has the challenge looked up
  in a zone where the operator can publish it (deploy/README.md).
- DNSSEC validation probe: a signed zone with a deliberately broken name; validating resolvers
  return SERVFAIL for it.
- ~~HTTP/3 SETTINGS: quic-go keeps only a map (order and `MAX_FIELD_SECTION_SIZE` are lost).~~ Done:
  quiccap reads them from the client's 1-RTT packets with the key log (`h3-settings` capture,
  `net.http3.quic` version 2).
- IPv6 in the lab; CGNAT-style port reuse tests for the attribution window.
- Catalog v2: interval bounds from lab data (`repro/envs`), and a probe for fractional layout units
  (Chromium and WebKit snap to 1/64 px, Gecko to 1/60 px). In the lab, Chromium loaded _both_
  intervals of a container sized `calc(1px / 3)` against a 0.33 px threshold, with a fixed width
  and with a shrink-wrapped one, so v1 leaves it out. Version 2 (`packages/css-probes`, catalog-v2)
  adds `measure.layout-unit` as the sum of 192 such boxes (63px or 64px), and `measure.page-zoom`,
  without which a page's CSS `zoom` would move that sum. A reader takes the layout unit only where
  `measure.page-zoom` loaded `99.5-120.5` and no other interval and the layout unit one interval:
  an unstable page zoom drops it even when `css-probe-bits-v2` settles it on `99.5-120.5`. A zoom
  within a scrollbar's width of 1 (about 0.99 to 1.015 on a 1280px viewport) still reads as none,
  and Firefox at 1.01 then reads Chromium's 63px. The bounds wait for lab data from more than
  Linux containers, and deployments for an analysis suite that reads version 2.
