# W7 contract proposal: visitor report, demo API and report statistics

- Track: W7 (demo and report UI)
- Status: decided by W5 and W9; contract in https://github.com/nunchi-dev/nunchi/pull/43
  (`schemas/visitor-report.schema.json`, `schemas/report-stats.schema.json`,
  `docs/specs/visitor-report.md`, `docs/specs/demo-api.md`), which supersedes this document once
  merged
- Affects: W1 (SDK), W3 (server capture, ingest), W4 (DNS and STUN probes), W5 (analysis), W9
  (adapters)

The demo (`packages/demo`) and the research dashboard (`packages/report-ui`) render data that no
shared contract describes yet: derived values (JA4, verdicts, uniqueness, adapter outputs) and
aggregate statistics. Until the contract exists, W7 develops against generated sample data that
follows the drafts below. This document lists the exact changes W7 asks for.

## 1. New schema: visitor report

**Files to add**

| File                                           | Content                                                                                         |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `schemas/visitor-report.schema.json`           | Move from `packages/demo/src/data/visitor-report.schema.json` (draft, JSON Schema 2020-12)      |
| `schemas/examples/visitor-report.example.json` | One complete report; `generateReport('brave-vpn')` in `packages/demo/src/mock` produces one     |
| `docs/specs/visitor-report.md`                 | The field semantics below                                                                       |
| Generated types                                | TypeScript from the schema (today hand-written in `packages/demo/src/data/model.ts`); Go for W3 |

`$id`: `urn:nunchi:schema:visitor-report:1`. One report per session; the server builds it from the
evidence bundle and keeps it no longer than the bundle.

**Shape** (all fields required; `null` marks a layer that is still being produced):

| Field                                                       | Meaning                                                                                              | Producer |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------- |
| `reportVersion`                                             | `1`                                                                                                  | W3       |
| `sessionId`, `generatedAt`                                  | Bundle session id (never the `sid` cookie value) and build time of this report                       | W3       |
| `registryVersion`, `consentLevel`                           | As in the collect payload                                                                            | W3       |
| `source`                                                    | `live`, or `sample` for generated data (the UI then says so)                                         | W3       |
| `algorithms`                                                | Algorithm ids behind the layers: `verdicts`, `uniqueness`, `units`                                   | W3, W5   |
| `network.{ip,tls,http2,tcp,dns,webrtc}`                     | Observed values: `{status: "ok", value, signals}` or `{status: "missing", reason, signals, detail?}` | W3, W4   |
| `browser.{environment,fonts,gpu,canvas,audio,systemColors}` | Same wrapper, derived from the SDK payload                                                           | W3, W5   |
| `verdicts.{bot,spoofing,privacy}`                           | `outcome` (`detected`, `suspected`, `not-detected`, `unknown`), `confidence`, `labels`, `evidence[]` | W5       |
| `uniqueness`                                                | Cohort uniqueness of the visitor's fingerprint, with counting `unit` and `window` (section 4)        | W5       |
| `adapters[]`                                                | W9's entries `{id, target, fidelity, layer, value, missing[], components, notes}` (section 3)        | W9, W3   |
| `storage`                                                   | `{stored, contributing, retainUntil, revisitTest}`; kept at most one hour, 30 days after opting in   | W3       |
| `evidence`                                                  | `{merkleRoot, files}` of the session's evidence bundle                                               | W3       |

- `signals` lists the registry ids each value came from; the UI shows them with their tier.
- `missing.reason` is one of `unsupported`, `blocked`, `consent`, `unavailable` (the deployment
  cannot observe it, for example SYN capture behind a load balancer) or `error`.
- Values the UI parses itself: the Akamai HTTP/2 string (`SETTINGS|WINDOW_UPDATE|PRIORITY|order`).

## 2. New API for the demo

Proposed as `docs/specs/demo-api.md`, implemented by W3. `POST /session` (unversioned, like `/plan`,
`/collect` and `/blobs`) opens the session and sets the HttpOnly `nunchi_sid` cookie; the demo sends
every request with credentials. Bodies are JSON.

| Method and path                         | Body                   | Answer                                                 | Notes                                                                                   |
| --------------------------------------- | ---------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `GET /v1/report`                        | —                      | `200` visitor report, partial while layers are pending | The demo polls (400 ms) until complete or 15 s; a later SSE variant can replace polling |
| `PUT /v1/report/contribution`           | `{"contribute": bool}` | `200` storage state                                    | Opt-in to the research dataset; sets `retainUntil` (30 days by default)                 |
| `DELETE /v1/report`                     | —                      | `200` storage state with nothing stored                | Deletes the session's bundle, contribution and re-visit test                            |
| `POST /v1/revisit-tests`                | `{}`                   | `201` `{testId, createdAt, expiresAt}`                 | Keeps the current fingerprint for 15 minutes, in memory or with a hard TTL              |
| `GET /v1/revisit-tests/{testId}/result` | —                      | `200` re-visit result (`$defs/revisitResult`)          | Compares the calling session with the saved fingerprint; `404` unknown, `410` expired   |

- Errors the UI distinguishes: `404`, `410`, `429` (rate limit, dedup spec), `5xx`.
- If the API is on another origin than the demo, it needs CORS with credentials for that origin.
  The demo's CSP allows the API origin in `connect-src` (`NUNCHI_DEMO_API_BASE`), the capture
  server's CSS probe path `/cp/` in `style-src`, `img-src` and `font-src`, and the resolver probe
  hosts `*.r.<zone>` in `img-src` and `connect-src` (`NUNCHI_DEMO_PROBE_ZONE`), and nothing else.
- Opting out and deleting also reach the contributions of earlier sessions, through the visitor
  cookie that opting in sets; the storage state lists them as `earlierContributions`.
- The re-visit link carries only `testId`. The comparison uses the fingerprint alone (plan §5.5);
  `testId` only selects which saved fingerprint to compare with.

## 3. Rule ids, findings, labels and adapter ids

**Decided by W5 (rules and verdicts).** The contract pull request will list the frozen ids; the demo
already follows them.

- Every evidence item carries `ruleId` (one of the 25 plan §5.7 ids, plus the indicators
  `datacenter-ip` and `anonymizer-ip`) and `finding`, the specific contradiction, unique across
  rules (for example `tcp-ttl-os-vs-ua` / `tcp-ttl-mismatch`, `webgl-renderer-vs-ua` /
  `software-renderer`, `automation-traces` / `automation-detected` with the indicator
  `headless-user-agent`). The UI localizes by `finding`, then `ruleId`, then shows the English
  `summary`; it has messages for every v1 finding in English and Korean.
- `params`: camelCase; values are strings, numbers, booleans, null or arrays of strings or numbers.
  `*Country` values are ISO 3166-1 alpha-2 in upper case, `*Os` values the OS-family vocabulary
  (`tcpOs` also `unix`). The UI formats them for the locale.
- Verdicts (`verdicts-v1`): bot and spoofing are `detected` on a high hit or two medium hits and
  `suspected` on one medium or two low hits; privacy is `detected` on any hit; `unknown` when every
  rule of the verdict was skipped. `confidence` is `null` until calibrated (v2). Evidence is ordered
  by severity, then `ruleId`.
- Verdict `labels` vocabulary: `webdriver`, `headless-chrome`, `datacenter`, `vpn`, `proxy`, `tor`,
  `brave-farbling`, `firefox-fpp`, `firefox-rfp` (with `standardized-values`, deferred to
  rules-v2), `safari-afp`, `antidetect-browser`.
- Adapters (**decided by W9**, `docs/proposals/W9-contract.md` §6): ids are algorithm ids
  `<name>-v<N>`: `fingerprintjs-v1`, `thumbmarkjs-v1`, `clientjs-v1` (A, client); `ja4-v1`,
  `akamai-h2-v1`, `ja3-v1`, `ja3n-v1`, `peetprint-v1`, `p0f-v1`, and `ja4t-v1`, `ja4h-v1` only
  when JA4+ is enabled (A, network); five measurement-set models (B) and
  `fingerprint-pro-matching-v1` (C), layer `model`. Entries carry `target {service, version,
  license, source}`, `missing[{signal, reason, detail, field?, component?}]`, `components` (values
  over 256 bytes as `{"$digest", "bytes"}`, JavaScript values as `$js` tags) and `notes`. For B and
  C the UI always shows "research-based model, not the vendor's actual ID".

## 4. Uniqueness definitions

**Decided by W5.**

- Cohort: the visitor's OS family (`env-spec` `os.family`, plus `other` for anything else or
  unknown; iPad is `ipados`). Counting unit: one browser instance per 30 days
  (`docs/specs/dedup.md`, layer 5).
- `sampleSize` N and `matches` k exclude the visitor's own browser instance;
  `oneIn` = (N + 1) / (k + 1) is exact, and the UI rounds it for display.
- `cohorts[].simpson`: unbiased Σnᵢ(nᵢ−1)/N(N−1) (plan §5.6); `shareUnique`: share of unique
  fingerprints. The UI always prints N next to "1 in N".
- `rarestSignals[]`: per registry signal, (N + 1) / (k_s + 1) with k_s the cohort browsers sharing
  the visitor's value, rarest first, every measured signal (the card shows the top five).
- `algorithm` follows the bundle id pattern `^[a-z0-9]+([.-][a-z0-9]+)*-v[1-9][0-9]*$`, for example
  `browser-fp-v1`.
- `dataset.origin`: `synthetic`, `lab` or `opt-in`; the demo never compares against visitors who did
  not opt in.

## 5. Other findings for the contract owner

- **Blob references:** the sample payload uses content-addressed blobs (`ref` equals `sha256`,
  `blobRefs` hold SHA-256 values) as contract pull request #10 specifies.
- **SDK type gap (W1):** `SignalResult` in `packages/sdk/src/core/types.ts` has no `blobRefs`,
  although `schemas/collect-payload.schema.json` defines it; W1 is adding the blob API.
- **A5 silent-audio replica (W2):** the demo's research mode ships a self-contained replica
  (`packages/demo/src/audio/silent-replica.ts`, tier T4, explicit opt-in, user activation, context
  always closed, with tests that enforce the cleanup). When W2's `audio.live.fft` collector is on
  `main`, the demo switches to it and drops its own copy.
- **Legal review (plan §13, items 10 and 11):** the demo names vendors in B and C adapter results
  (with the disclaimer) and describes the August 2026 marketplace incident without naming the
  company; the linked analyses name it.

## 6. Report statistics for the research dashboard

`packages/report-ui` (https://github.com/nunchi-dev/nunchi/pull/23) shows aggregate statistics
from the analysis store (W5). Added as `schemas/report-stats.schema.json`
(`urn:nunchi:schema:report-stats:1`) in https://github.com/nunchi-dev/nunchi/pull/43, with a copy
in `packages/report-ui/src/data/report-stats.schema.json`, served read-only to operators (not
public):

| Method and path     | Query                              | Answer                                         |
| ------------------- | ---------------------------------- | ---------------------------------------------- |
| `GET /v1/stats`     | `from`, `to` (dates)               | `200` report statistics (below)                |
| `GET /v1/anomalies` | `os`, `kind`, `severity`, `cursor` | `200` `{items: anomaly[], next: cursor\|null}` |

Report statistics (**decided by W5**, which produces them):

| Field                                                      | Meaning                                                                                                                                                                                                               |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `statsVersion`, `generatedAt`, `registryVersion`, `source` | As in the visitor report                                                                                                                                                                                              |
| `dataset`                                                  | `label` and `origin` (`synthetic`, `lab`, `opt-in`)                                                                                                                                                                   |
| `unit`, `window`                                           | Counting unit `browser-instance` and `window {from, to, days}` (dedup spec)                                                                                                                                           |
| `algorithms`                                               | Versions behind the figures, for example `units-browser-instance-v1`, `uniqueness-v1`, `smr-v1`                                                                                                                       |
| `fingerprint`                                              | Identifier the uniqueness figures refer to: `{id: browserFP\|deviceFP\|networkFP, algorithm}`                                                                                                                         |
| `minCount`                                                 | k-anonymity threshold, default 10: values seen fewer times fold into `otherCount`, and per-OS rows with `sampleSize` below it are omitted                                                                             |
| `cohorts[]`                                                | Per OS: `os`, `sampleSize`, `shareUnique`, `simpson`, `entropyBits`                                                                                                                                                   |
| `signals[]`                                                | `signal` and, per OS, `byOs[]`: `sampleSize`, `successRate`, `distinctValues`, `shareUnique`, `simpson`, `entropyBits`, `smr` (`null` for signals outside the fingerprint), `topValues[{label, count}]`, `otherCount` |
| `rules[]`                                                  | `ruleId`, `severity` and, per OS, `byOs[{os, hits, evaluated, sampleSize}]`; `evaluated` counts the units where the rule was not skipped and is the rate's denominator. Indicators included                           |

- `smr` is the single-measurement removal of plan §5.6: the share of uniquely identified browsers
  that stop being unique when the signal is removed. `simpson` is the unbiased estimator above.
  The dashboard's sample data uses reference implementations of both
  (`packages/report-ui/src/mock/metrics.ts`) that W5 can compare against.
- An anomaly is `{sessionId, observedAt, os, browser, kind, ruleId, finding, severity, signals,
  params, summary}`; `kind` is the verdict it feeds and `sessionId` a pseudonym, never an address.
- The capture server serves both on its operator listener only (loopback, optional bearer token, no
  CORS). The dashboard reads them through its dev or preview server, or from a snapshot build
  (`packages/report-ui/README.md`, "Server statistics"); a hosted live view would need the server
  to answer another origin.

## 7. Deployment settings (no domain hard-coded)

| Variable                     | Purpose                                             | Default                                    |
| ---------------------------- | --------------------------------------------------- | ------------------------------------------ |
| `NUNCHI_DEMO_PUBLIC_ORIGIN`  | Absolute URLs in share links and Open Graph tags    | the page's own origin                      |
| `NUNCHI_DEMO_API_BASE`       | Server API base (section 2); empty uses sample data | empty                                      |
| `NUNCHI_DEMO_SOURCE_URL`     | "Read the server code" link                         | `github.com/nunchi-dev/nunchi` server tree |
| `NUNCHI_DEMO_SAMPLE_PERSONA` | Sample browser shown without an API                 | `windows-chrome`                           |
| `NUNCHI_DEMO_PROBE_ZONE`     | DNS zone of the resolver probe, for the CSP         | empty: no resolver probe                   |

The build pre-renders share pages (`/s/<lang>/<os>-<bucket>/`) and Open Graph images
(`/og/<os>-<bucket>.png`), so a static host serves link previews without server code.
