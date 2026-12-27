# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Copies of the dataset in ClickHouse and PostgreSQL ([ADR 0009](docs/adr/0009-analytical-storage.md)):
  with `--clickhouse-url-file` or `--postgres-url-file` (or `NUNCHI_CLICKHOUSE_URL`,
  `NUNCHI_POSTGRES_URL`) the analysis worker copies its index of contributed sessions there.
  ClickHouse gets a row per session and per session and signal, with the signal's L1 hash and its
  `value`, the normalized fields that the hash covers (a value over 64 KiB as its digest), of the
  signals that the index records only. PostgreSQL gets the sessions, their visitors by the index's
  keyed digest and their anomaly items, and no signal value; it needs `nunchi-analysis[postgres]`
  (psycopg, LGPL-3.0), or the image built with `--build-arg POSTGRES=1`. What the index forgets, the
  databases are told first: ClickHouse writes the parts anew and drops the old ones ten seconds
  later, with no session id in any query's text, and PostgreSQL writes its tables anew
  (`VACUUM FULL`) within a minute. What they are to be told waits in the index file, so a database
  that is away loses nothing.
- PNG cores for Firefox's canvas randomization. Firefox adds a `deBG` chunk to every canvas PNG
  whose value changes with the session and the site while the pixels stay the same, so
  `pngSha256` changed at every session of one Firefox. `render.canvas2d` version 3 and
  `render.webgl-image` version 2 add `pngCore`: for each variant that emitted a PNG, the SHA-256
  of its critical chunks and the names of the ancillary chunks left out (the record holds only the
  chunks' names; the PNG blob that travels with it still holds the bytes). Suite `derive-v7`, the
  latest, hashes those images by their cores (`norm-render.canvas2d-v2`,
  `norm-render.webgl-image-v1`); the adapters read the new versions as before, their variants
  being unchanged. Upgrading the SDK changes the canvas and WebGL image signal hashes of the same
  browser once, in every suite: `derive-v7` hashes the cores, and earlier suites, whose
  normalizers stay as they are, hash records of the new versions with `norm-generic-v1`. Stored
  visits from an older SDK therefore differ from new ones in those two signals once.

- CreepJS port, stage 2 of 7 (`docs/adapters/creepjs.md`): `nunchi_analysis.adapters.creepjs`
  builds CreepJS's stable fingerprint `creep` from its loose one and hashes it to the FP ID as
  CreepJS 10aa672 does, checked against CreepJS's own page in Chromium, Firefox and WebKit and
  against 111 variants run through its own code in Node. Not an adapter yet: nothing registers or
  runs it.

- Round-trip times off Linux: `net.rtt` version 2 reads the kernel's TCP statistics on macOS
  (`TCP_CONNECTION_INFO`, whole milliseconds) and Windows 10 1703 and later (`SIO_TCP_INFO`), with
  `source` naming which and `unavailable` the members it lacks. Before, a capture server off Linux
  recorded no `tcpInfo`. macOS gives whole milliseconds, so an RTT under 1 ms reads 0 there. CI runs
  the package's tests on macOS and Windows, where they read real values, and vets the package for
  both on Linux.
- CSS probe catalog version 2 (`CATALOG_V2`, `generated/nunchi-css.v2.json`): version 1 with every
  bit kept, and two measurements after it. `measure.layout-unit` is 192 boxes of `calc(1px / 3)`,
  63px wide where the engine lays out in 1/64 px (Chromium, WebKit) and 64px where it does in
  1/60 px (Gecko); `measure.page-zoom` tells a page whose CSS `zoom` would move that sum. The
  generator's container measurements take `repeat`. Deployments keep serving version 1 until
  `-css-catalog` names the new file, which server releases now ship beside version 1. Analysis
  reads version 1 only so far (rule R25 and the #50 settling skip a version 2 set), so switch a
  deployment only once an analysis suite reads version 2.
- HTTP/3 SETTINGS in wire order (`net.http3.quic` version 2): quiccap opens the client's first
  1-RTT packets with the key that crypto/tls writes to its key log, on a copy, and records the
  start of its control stream as an `h3-settings` capture (`network/h3-settings.bin`, meta
  `quiccap.H3Settings`), with what quic-go's map loses: the order, `MAX_FIELD_SECTION_SIZE` and
  GREASE settings. Nothing else of those packets is kept, and the keys are forgotten with the
  frame, at most 10 s after the connection came. The capture can come once a session bound the
  connection: the store then keeps the connection's records as long as the session's, and a session
  that contributes counts it among what its network keeps. No settings are hashed yet.
- TURN over TCP and TLS for networks that block UDP: with `-turn-tcp-listen` and
  `-turn-tls-listen` (`-turn-tls-public` names the host that the TLS certificate covers) the STUN/TURN
  probe also takes STUN messages over TCP connections, and plans add an `iceServers` entry with
  `turn:…?transport=tcp` and `turns:…?transport=tcp` URLs and the same credentials. Their
  `network/stun.jsonl` records carry `transport` `tcp` or `tls`; allocations are refused as over
  UDP, and `natMapping` counts UDP alone. Each network may hold 64 connections at once; one ends 2 s
  after its allocation is refused, and at the first byte that cannot start a STUN message.
  `nunchi.turn.connections.active`, `.opened` and `.refused` count them by `nunchi.turn.transport`.
- `nunchi-server -stats-origins`: a dashboard on another origin can read `GET /v1/stats` on the
  admin listener. The listed origins (exact, empty by default) get CORS headers for that route and
  its preflight only, with a bearer token and no credentials; `/v1/anomalies` and `/admin/v1/*`
  stay closed to every page of another origin. `-stats-token-file` (or `NUNCHI_STATS_TOKEN`) gives
  the listener a second token that reads `/v1/stats` alone, for the page to hold. The server does
  not start with `-stats-origins` and neither token, or with `-admin-client-ca`.
- Suite `derive-v6`: `derive-v5` with rule set `rules-v2`, which keeps the rules of
  `rules-v1` and adds 25 consistency rules (R26 to R50: UA-CH brands, mobile flag and versions,
  `Sec-CH-UA` and `User-Agent` headers against JavaScript, `vendor`, `productSub`, `oscpu` and
  Chromium-only APIs against the engine, touch and pointer against phone user agents, pixel ratio,
  colour depth and orientation against CSS, HTTP/2 window, GREASE, missing fetch metadata and client
  hints, PDF viewer, `window.chrome`, frozen user-agent tokens, TCP timestamps) and four indicators:
  Firefox resistFingerprinting (`standardized-values`, label `firefox-rfp`), software hints from
  fonts, virtual machines, remote desktops and emulators from the WebGL renderer, and
  contradictions in several layers that anti-detect browsers rewrite. Reference data
  `reference-v2` and verdicts `verdicts-v2` (labels `virtual-machine`, `firefox-rfp`) come with it;
  remote desktops, emulators and software hints feed no verdict. The suite also computes the
  registry derivation `sha256-v1`: the SHA-256 of the audio and canvas blobs a record names, checked
  against the bytes the bundle holds (`null` for a missing or damaged blob). The demo explains every
  new finding in English and Korean.

- Extension observer: the workers and worklets a page starts (`worker.start`: kind, scheme, the
  http(s) script URL, module or not, and the script that started it). Their code is not observed,
  so the popup says how many the page started, and Radar's report gives `startedWorkers` per site
  and `sitesWithWorkers` in its summary (service workers, which Radar blocks, are left out there).
- Reproducibility tools: pinned Firefox (Mesa llvmpipe on Xvfb) and WebKit images with their own
  golden fixtures, checked in CI next to Chromium; runner `local-playwright` for the host's own
  browsers; `.tar` and `.tar.zst` evidence bundles in `nunchi verify`, `recompute`, `diff` and
  `replay` (`--max-bytes` for larger lab archives) and in `run --out` (with `--plan` or one run);
  env spec `network.jitterMs`, `lossPercent`, `mtu` and `proxy: http`, with proxy, VPN and
  lossy-link scenarios in `repro/envs/`.
- Research dashboard on a server's statistics: with `NUNCHI_REPORT_API_BASE=/` the dev and
  preview servers answer `GET /v1/stats` and `GET /v1/anomalies` from the capture server's operator
  listener (`NUNCHI_ADMIN_URL`, `NUNCHI_ADMIN_TOKEN`, which stay out of the page), for requests
  from this machine and for exactly those two paths, and
  `pnpm --filter @nunchi/report-ui build:snapshot` builds a static dashboard from a snapshot of
  them (`dist/snapshot.json`, checked against the schema). A snapshot build says when it was taken;
  it leaves the pseudonymous anomaly list out unless `--with-anomalies` asks for it, and then says
  that later withdrawals are not in it. `NUNCHI_REPORT_SNAPSHOT_URL` points a build at a snapshot
  file written by `pnpm snapshot`. A dashboard on another origin reads `/v1/stats` without
  cookies, with the server's stats token, which the reader types (kept for the tab, never built
  in), and says that such a server lists no anomalies to it.
- CSS probes that the SDK cut off (issue #83): when its 5 second limit removes the probes before
  their loads are over, the SDK requests the catalog version's `cutoff` URL, the capture server
  records it as a `cutoff` load, and both decoders (`decode(…, { cutOff: true })`, Go
  `DecodeCutOff`) give values only for the probes that loaded instead of reading the rest as false.
  Suite `derive-v4` is `derive-v3` with the normalizer `norm-css.nojs-probes-v2`,
  which hashes a cut-off set as its catalog, version and `cutOff`. The payload carries the cut as
  well (`probes.cssCutOff`), and ingest records it under the payload's nonce, so a cut-off request
  that the SDK cancels, that the page's policy blocks or that comes after the payload still marks
  the set. Firefox, which lists no image of a stylesheet of another origin, now lists them: there
  (told by `-moz-appearance`, which only Gecko takes) the SDK loads such a stylesheet before the
  probe markup is on the page and turns it off once it is in, and the page and the probe frame
  adopt a copy of its rules (`adoptedStyleSheets`), so a Firefox page also finishes when its loads
  are over and is marked when they were cut off. Chromium and WebKit link it as before.
- CSS measurements that load two intervals (issue #50; Firefox lays `serif-ch` and
  `monospace-ch` out once before its fonts are ready): decoding algorithm `css-probe-bits-v2`,
  now the default in TypeScript (`decode`) and Go (`Decode`, `DecodeCutOff`), reads such a
  measurement as the interval whose last load came last and lists it in `settled`;
  `css-probe-bits-v1` stays computable (`{ algo: DECODE_ALGO_V1 }`, Go `DecodeVersion`). Suite
  `derive-v5` is `derive-v4` with `norm-css.nojs-probes-v3`, which hashes only that
  interval.
- `cssBits` in `derived/network.json`: the capture server decodes the session's CSS probe loads
  with the catalog it serves (`css-probe-bits-v2`, Go `DecodeCutOff`) when it seals the bundle.
  Before, only `nunchi-probes lab` decoded them, so rule R25 skipped every bundle that
  `nunchi-server` sealed. The visitor report reads the adapters' text values beside it.
- `natMapping` in `derived/network.json`: a capture server that runs its STUN/TURN probe classifies
  the session's STUN requests and accepted TURN authentications (`nat-mapping-v1`, Go
  `stun.ClassifyMapping`) when it seals the bundle, one RFC 4787 verdict per transport and address
  family, as the W4 contract and the registry's `media.ice` `derived` entry describe.
- Collect payload and SDK contract: the `sharedworker` execution context (payload `ctx` and
  registry `contexts`), `skipped[].ctx` for skips outside the window, the tagged form of JavaScript
  values JSON cannot carry (`$js`, schema `$defs/jsTagged`, including strings with unpaired
  surrogates so that request bodies stay I-JSON), the beacon compression signal
  (`?encoding=gzip`), the `/collect` answer with the next payload's `nonce` for follow-up payloads,
  the media types `application/vnd.nunchi.f32le` and `application/vnd.nunchi.events-f64le`, the
  registry side effects `writes_storage` and `starts_sensor`, and the collection plan's `probes`
  (ICE servers with TURN credentials, resolver probe URL and CSS probe stylesheet for the page
  nonce), with TypeScript, Go and Python types.
- Browser extension store packaging: `pnpm --filter @nunchi/extension package` writes deterministic
  Chrome/Edge and Firefox archives, the source archive that addons.mozilla.org asks for, and the
  store icons; every build carries the project's LICENSE and NOTICE and the licences of the
  libraries bundled into it. Draft privacy policy and store text in `packages/extension/store/`.
- Radar `--pages <n>`: after a site's home page, visit up to n - 1 pages of the same site that it
  links to, each as a visit of its own (fresh context, robots.txt, pre-flight, proxy, deadline),
  with links read in a script world of Radar's own, 1 s apart. Links are not followed where the
  home page asks robots not to, nor when marked `nofollow`, `ugc` or `sponsored` or when they name
  an account or shopping action; a linked page that redirects to another site is discarded
  (`left-site`). The report lists the linked pages and counts each site once
  (`summary.linkedPages`). Without `--pages`, `run.json` and the report are as before.

- Release automation, prepared and not in use (`docs/releasing.md`): a tag-driven release workflow
  that builds the npm packages, the `nunchi-server` binaries, the Python package and the extension
  archives reproducibly, writes a CycloneDX 1.6 SBOM for each artifact, signs every file with
  Sigstore and attests its SLSA build provenance. Publishing to GitHub Releases (as a draft), npm
  and PyPI stays off until a repository variable turns it on; only a tag pushed on a commit of
  `main` releases, and every other run is a dry run. An OpenSSF Scorecard workflow (pushes to
  `main`, weekly and on branch protection changes) reports to code scanning. The Python package
  carries the classifier `Private :: Do Not Upload` until its first release.

### Changed

- Env spec `network.proxy` takes only `http` (breaking for the env-spec contract): it was any
  string, which every runner refused, so no spec could use it. `specVersion` stays 1, since no
  valid spec that a runner accepted changes meaning.
- Golden fixtures leave out the raw members an engine computes by the host CPU: for Firefox, the
  pixels of `render.canvas2d`'s `gradients-blend` scene (`HOST_DEPENDENT_RAW`, Skia's software
  raster differs between AVX-512 and CI's runners).
- Go 1.26 is the minimum supported version (`go 1.26.0` in `go.work` and `server/go.mod`): Go 1.25
  left upstream support with the Go 1.27 release, and current `golang.org/x` modules require newer
  toolchains. CI tests the latest 1.26 patch and the current stable release.
- Blob references are SHA-256 content addresses: `blobs[].ref` must equal `sha256`, and `blobRefs`
  hold SHA-256 values (breaking for the unreleased payload contract).
- Signal registry 0.3.0 declares the derived values `p0f` and `ja4t` (N2), `akamaiH2` (N4) and
  `ja4h` (N6). JA4T and JA4H are computed only when JA4+ is enabled (FoxIO License 1.1).
- Evidence bundles gain `network/signals.jsonl` (parsed server-side signal records) and
  `derived/network.json` (network adapter outputs). Every derived file has one writer, uses
  canonical JSON, and records its algorithm ids; the manifest's `algorithms` also names the
  analysis `suite`.
- Evidence bundles describe the capture server's network files: `network/connections.jsonl`, the
  per-kind observation files (`tls`, `rtt`, `ip-intel`, `dns`, `stun`), numbered distinct
  captures, the primary-connection rule of per-connection server records, and the connection each
  network adapter takes (`ja4Quic` for QUIC). `derived/adapters.json` holds the client and model
  adapter outputs. Dataset-dependent outputs (uniqueness, anomaly items, statistics) stay outside
  the bundle and its Merkle root. Visitor retention is one hour, 30 days after opting in.
- The bundle's Merkle root gains a metadata leaf (`manifest.json`: the SHA-256 of the canonical
  manifest without `merkleRoot` and `signature`), so a signature authenticates every manifest field
  (breaking: roots computed over the files alone no longer verify). Captures are stored with
  credentials replaced, `nonces` lists only closed nonces, the TLS record layout counts runs and
  marks alerts, and `network/tls-records.bin` keeps the bytes of a ClientHello that could not be
  read.
- License confirmed: Apache License 2.0 ([ADR 0003](docs/adr/0003-license-apache-2.md) accepted).
- `verdicts-v1` evidence of `bot-behavior` lists the untrusted event types in `untrustedTypes`[]
  in place of `untrustedPointerRows`, as the analysis writes them.
- The admin API's bundle export takes `maxBytes` and answers `413 bundle-too-large` for a larger
  bundle before it reads any of its files. It sends one file at a time instead of building the
  archive in memory, and a file that cannot be sent ends the connection. The bundle feed reads only
  what is new to its reader, and the pending list never shows a bundle behind a cursor already given.
- The admin API's pending list tags each session with its network (`network`: a keyed digest of the
  client prefix, with a key that the server process draws when it starts and keeps nowhere), and
  the analysis worker takes the networks in turn. A network that opens many sessions holds up its
  own, and no longer the visitors of the others.
- A visitor report's `uniqueness` is also `null` when the session was analysed while the dataset was
  still being measured.
- Getters replaced by JavaScript are a `verdicts-v1` indicator of their own, `tampered-getters`
  (info, privacy), and no longer count as `automation-traces`.
- Verdict evidence `params` are bounded: a string longer than 256 characters is cut to its first
  255, followed by `…`, and an array keeps its first 64 items.
- Payloads nest arrays and objects at most 56 levels deep (ingest answers a deeper one with `400`).
  The bundle's own JSON files nest at most 64 levels and hold at most 64 MiB each, and readers
  accept every file within both. Documents that embed raw values wrap them at most 7 levels deeper.
  They put values over 4 KiB in a one-level digest form, whose member name `$digest` is reserved;
  rule params and adapter gaps cut strings to 256 characters and arrays to 64 items; adapter
  entries keep the visitor report's own digest; identifiers are written whole. So one session's
  analysis stays within the 32 MiB the derived upload accepts. Client blobs are opaque bytes
  whatever their media type.
- A session holds at most 64 payloads and 16 MiB of payload bodies (`413 session-full`), and byte
  limits count a payload's body at the larger of its decompressed size and its canonical size.
  Together these keep every payload that ingest accepts readable by the analysis.
- The visitor report has a new required member, `analysis`, which says where its `verdicts`,
  `uniqueness` and `adapters` come from: `none` (no analysis yet), `previous` (an analysis of
  earlier evidence of the visit, shown until the next one) or `current`. Clients poll until it is
  `current`.
- A page of another origin than the collection API links the CSS probe stylesheet with CORS, so
  that the browser lists its loads. The probe URLs answer with `Access-Control-Allow-Origin: *`.
- The Firefox build of the browser extension needs Firefox 140 (was 128), the first desktop
  version that reads its `data_collection_permissions` declaration. This is a choice, which clears
  a `web-ext lint` warning; 128 also accepts the declaration.
- The Firefox build of the browser extension asks for `match_origin_as_fallback` as the Chromium
  build does, so it also observes frames with an opaque origin (a sandboxed `srcdoc`, a blank
  frame made by a `data:` frame); Firefox put no content script there before. A browser test
  installs the Firefox build as a temporary add-on and checks these frames.

### Added

- Capture server API specification (`docs/specs/server-api.md`): the collection and admin APIs,
  session credentials (public session id, secret cookie token), captures stored without
  credentials, the nonce chain (only an open nonce adds evidence), the admin listener's
  DNS-rebinding guard, the visitor cookie, retention and deletion, and problem-detail errors. The
  collect payload's `sid` is the public session id returned by `POST /session`.
- Read models for the public demo and the research dashboard: `schemas/visitor-report.schema.json`
  (what `GET /v1/report` returns: network and browser layers, `verdicts-v1` with rule and finding
  ids, visitor uniqueness, service fingerprint adapters, the storage state with earlier
  contributions, and the layer-based re-visit result) and `schemas/report-stats.schema.json`
  (operator statistics with k-anonymity, and the anomaly list), with examples validated in CI.
  Specifications: [visitor report](docs/specs/visitor-report.md) and
  [demo API](docs/specs/demo-api.md) (public and operator endpoints, withdrawal and deletion
  through the visitor cookie, errors, CORS, CSRF and the demo's content security policy).
- Design of the environment emulator, an offline generator of synthetic signal sets for adapter
  tests, detector evaluation and uniqueness estimates, with its containment rules: offline use
  only, no transport and no value-to-wire serializers (plan §6.9,
  [ADR 0007](docs/adr/0007-environment-emulator.md)).
- Evidence bundles keep every accepted payload envelope (`client/payloads/<payloadId>.json`) and
  serialise every JSON document and JSON Lines record canonically (RFC 8785, I-JSON), with shared
  test vectors in `schemas/examples/canonical-json.vectors.json`. Envelopes stay within the
  payload limits (56 levels, sizes counted on the canonical form) and the limits on bundle files
  (64 levels, 64 MiB). Client blobs take their file extension from their media type, and every
  bundle with a segment lists `client/signals.jsonl`. The ingest replay mode is specified: it
  rebuilds a bundle's client part (the `client/` files, `segments` and `missingBlobs`), checks
  replayed payloads against the same limits and never records the replaying connection. `payloadId`
  must be a UUID in canonical lowercase form. Environment specs gain `image` and `hardware`.
- Development workflow ([ADR 0006](docs/adr/0006-development-workflow.md), CONTRIBUTING.md):
  trunk-based branching with squash merges, Conventional Commit pull-request titles checked by the
  `pr-title` workflow, the aggregate `ci-ok` check for branch protection, per-component versioning
  and release conventions, contract-change and parallel-track rules.
- Project plan and research notes (Korean) under `docs/`.

- Monorepo skeleton: pnpm workspaces with Turborepo (TypeScript), a Go workspace (`server/`) and a
  uv-managed Python package (`analysis/`), with path-filtered CI jobs.
- Signal registry (`registry/signals.yaml`) covering all 80 catalog items, validated against
  `registry/signals.schema.json`, plus code generation of signal constants for TypeScript, Go and
  Python.
- JSON Schemas for the collect payload, the evidence-bundle manifest and emulator environment specs,
  with examples validated in CI.
- `@nunchi/sdk` core: collector contract, runner (consent and requirement gating, per-collector
  timeouts, error capture, timing, repeat-stability detection) and the `env.navigator` collector.
- Architecture decision records 0001–0004 and contract specifications under `docs/`.
- Duplicate-collection prevention ([ADR 0005](docs/adr/0005-dedup-layers.md),
  `docs/specs/dedup.md`): plan-request and collection-plan schemas; `payloadId`, `attempt`, `mode`,
  `planId` and `envDigest` in the collect payload; bundle `segments` and file `occurrences`; the
  runner's `only` option and the `plan` skip reason.
- Registry 0.2.0: `goldenFixture` (golden fixtures for deterministic `raw` signals) and `refresh`
  (re-collection rules with defaults by stability), exported by the generated constants.
- Contract limits: payload size limits (`PAYLOAD_LIMITS`), the `unsupported` skip reason with an
  optional `supports()` feature test on collectors, and `retainUntil` and `grantedPermissions` in
  the bundle manifest.
