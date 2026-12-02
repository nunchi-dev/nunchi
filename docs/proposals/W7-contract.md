# W7 contract proposal: visitor report, demo API and report statistics

- Track: W7 (demo and report UI)
- Status: proposed, waiting for the contract owner
- Affects: W1 (SDK), W3 (server capture, ingest), W4 (DNS and STUN probes), W5 (analysis), W9
  (adapters)

The demo (`packages/demo`) and the research dashboard (`packages/report-ui`) render data that no
shared contract describes yet: derived values (JA4, verdicts, uniqueness, adapter outputs) and
aggregate statistics. Until the contract exists, W7 develops against generated sample data that
follows the drafts below. This document lists the exact changes W7 asks for.

## 1. New schema: visitor report

**Files to add**

| File                                           | Content                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `schemas/visitor-report.schema.json`           | Move from `packages/demo/src/data/visitor-report.schema.json` (draft, JSON Schema 2020-12)       |
| `schemas/examples/visitor-report.example.json` | One complete report; `generateReport('windows-chrome')` in `packages/demo/src/mock` produces one |
| `docs/specs/visitor-report.md`                 | The field semantics below                                                                        |
| Generated types                                | TypeScript from the schema (today hand-written in `packages/demo/src/data/model.ts`); Go for W3  |

`$id`: `urn:nunchi:schema:visitor-report:1`. One report per session; the server builds it from the
evidence bundle and keeps it no longer than the bundle.

**Shape** (all fields required; `null` marks a layer that is still being produced):

| Field                                                       | Meaning                                                                                              | Producer |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------- |
| `reportVersion`                                             | `1`                                                                                                  | W3       |
| `sessionId`, `generatedAt`                                  | Session and build time of this report                                                                | W3       |
| `registryVersion`, `consentLevel`                           | As in the collect payload                                                                            | W3       |
| `source`                                                    | `live`, or `sample` for generated data (the UI then says so)                                         | W3       |
| `network.{ip,tls,http2,tcp,dns,webrtc}`                     | Observed values: `{status: "ok", value, signals}` or `{status: "missing", reason, signals, detail?}` | W3, W4   |
| `browser.{environment,fonts,gpu,canvas,audio,systemColors}` | Same wrapper, derived from the SDK payload                                                           | W3, W5   |
| `verdicts.{bot,spoofing,privacy}`                           | `outcome` (`detected`, `suspected`, `not-detected`, `unknown`), `confidence`, `labels`, `evidence[]` | W5       |
| `uniqueness`                                                | Cohort uniqueness of the visitor's fingerprint (section 4)                                           | W5       |
| `adapters[]`                                                | `{id, target, fidelity: A\|B\|C, layer, value, missing[], components}` (plan §5.8); never grade D    | W9, W3   |
| `storage`                                                   | `{stored, contributing, retainUntil, revisitTest}`; default nothing stored                           | W3       |
| `evidence`                                                  | `{merkleRoot, files}` of the session's evidence bundle                                               | W3       |

- `signals` lists the registry ids each value came from; the UI shows them with their tier.
- `missing.reason` is one of `unsupported`, `blocked`, `consent`, `unavailable` (the deployment
  cannot observe it, for example SYN capture behind a load balancer) or `error`.
- Values the UI parses itself: the Akamai HTTP/2 string (`SETTINGS|WINDOW_UPDATE|PRIORITY|order`).

## 2. New API for the demo

Proposed as `docs/specs/demo-api.md`, implemented by W3. The session is the server's `sid` cookie;
the demo sends every request with credentials. Bodies are JSON.

| Method and path                         | Body                   | Answer                                                 | Notes                                                                                   |
| --------------------------------------- | ---------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `GET /v1/report`                        | —                      | `200` visitor report, partial while layers are pending | The demo polls (400 ms) until complete or 15 s; a later SSE variant can replace polling |
| `PUT /v1/report/contribution`           | `{"contribute": bool}` | `200` storage state                                    | Opt-in to the research dataset; sets `retainUntil` (30 days by default)                 |
| `DELETE /v1/report`                     | —                      | `200` storage state with nothing stored                | Deletes the session's bundle, contribution and re-visit test                            |
| `POST /v1/revisit-tests`                | `{}`                   | `201` `{testId, createdAt, expiresAt}`                 | Keeps the current fingerprint for 15 minutes, in memory or with a hard TTL              |
| `GET /v1/revisit-tests/{testId}/result` | —                      | `200` re-visit result (`$defs/revisitResult`)          | Compares the calling session with the saved fingerprint; `404` unknown, `410` expired   |

- Errors the UI distinguishes: `404`, `410`, `429` (rate limit, dedup spec), `5xx`.
- If the API is on another origin than the demo, it needs CORS with credentials for that origin;
  the demo's CSP allows the API origin in `connect-src` (`NUNCHI_DEMO_API_BASE`).
- The re-visit link carries only `testId`. The comparison uses the fingerprint alone (plan §5.5);
  `testId` only selects which saved fingerprint to compare with.

## 3. Rule ids, labels and adapter ids

The UI localizes evidence by `ruleId` (falling back to the English `summary`), so ids must be
stable. Proposed ids for the plan §5.7 rules that the sample data uses, with the parameters the
messages read:

| Plan §5.7 | `ruleId`                                    | `params`                                 |
| --------- | ------------------------------------------- | ---------------------------------------- |
| 2, 4      | `ua-chrome-without-pq`                      | `uaVersion`                              |
| 6         | `tcp-ttl-os-vs-ua`                          | `tcpOs`, `ttl`, `uaOs`                   |
| 7         | `small-mss-datacenter`                      | `mss`, `asOrg`                           |
| 8         | `timezone-vs-geoip`                         | `timeZone`, `ipCountry`                  |
| 10        | `webrtc-ip-vs-http-ip`                      | —                                        |
| 11        | `dns-country-vs-ip`                         | `resolverCountry`, `ipCountry`           |
| 13        | `webgl-renderer-vs-ua`, `software-renderer` | `renderer`, `uaOs`                       |
| 15        | `fonts-vs-os`                               | `missing`, `unexpected`, `uaOs`          |
| 18        | `render-noise`                              | `scope` (`per-call`, `per-site`), `runs` |
| 23        | `automation-traces`, `headless-user-agent`  | `trace`, `token`                         |
| —         | `datacenter-ip`, `standardized-values`      | `asOrg`; `fonts`, `renderer`             |

- Parameters whose name ends in `Country` carry ISO 3166-1 alpha-2 codes; the UI shows region names.
- Verdict `labels` vocabulary: `webdriver`, `headless-chrome`, `datacenter`, `vpn`, `proxy`, `tor`,
  `brave-farbling`, `firefox-fpp`, `firefox-rfp`, `safari-afp`, `antidetect-browser`.
- Adapter ids: `fingerprintjs`, `thumbmarkjs`, `ja4`, `akamai-h2`, `ja4t` (grade A);
  `fingerprint-pro-model`, `akamai-bot-manager-model` (B); `fingerprint-pro-matching` (C). For B and
  C the UI always shows "research-based model, not the vendor's actual ID".

Owner of the final ids: W5 (rules) and W9 (adapters). W7 adapts its message tables to whatever they
choose.

## 4. Uniqueness definitions

- Cohort: the visitor's OS family (`env-spec` `os.family`, plus `other`). Counting unit: one browser
  instance per 30 days (`docs/specs/dedup.md`, layer 5).
- `sampleSize` N: browsers in the cohort; `matches` k: browsers with exactly the visitor's
  fingerprint, the visitor excluded; `oneIn` = (N + 1) / (k + 1), rounded.
- `cohorts[].simpson`: unbiased Σnᵢ(nᵢ−1)/N(N−1) (plan §5.6); `shareUnique`: share of unique
  fingerprints. The UI always prints N next to "1 in N".
- `rarestSignals[]`: per-signal "1 in N" for the visitor's value, rarest first.
- `dataset.origin`: `synthetic`, `lab` or `opt-in`; the demo never compares against visitors who did
  not opt in.

## 5. Other findings for the contract owner

- **SDK type gap (W1):** `SignalResult` in `packages/sdk/src/core/types.ts` has no `blobRefs`,
  although `schemas/collect-payload.schema.json` defines it. The demo's sample payload adds it
  locally.
- **A5 silent-audio replica (W2):** the demo's research mode ships a self-contained replica
  (`packages/demo/src/audio/silent-replica.ts`, tier T4, explicit opt-in, user activation, context
  always closed, with tests that enforce the cleanup). When W2 lands the `audio.live.fft` collector,
  either the demo switches to it or W2 reuses these cleanup tests.
- **Legal review (plan §13, items 10 and 11):** the demo names vendors in B and C adapter results
  (with the disclaimer) and describes the August 2026 marketplace incident without naming the
  company; the linked analyses name it.

## 6. Report statistics for the research dashboard

`packages/report-ui` (https://github.com/nunchi-dev/nunchi/pull/23) shows aggregate statistics
from the analysis store (W5). Proposed as `schemas/report-stats.schema.json`
(`urn:nunchi:schema:report-stats:1`; draft in `packages/report-ui/src/data/report-stats.schema.json`),
served read-only to operators (not public):

| Method and path     | Query                              | Answer                                         |
| ------------------- | ---------------------------------- | ---------------------------------------------- |
| `GET /v1/stats`     | `from`, `to` (dates)               | `200` report statistics (below)                |
| `GET /v1/anomalies` | `os`, `kind`, `severity`, `cursor` | `200` `{items: anomaly[], next: cursor\|null}` |

Report statistics:

| Field                                                                 | Meaning                                                                                                                                                                  |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `statsVersion`, `generatedAt`, `registryVersion`, `source`, `dataset` | As in the visitor report                                                                                                                                                 |
| `fingerprint`                                                         | Identifier the uniqueness figures refer to, for example `{id: "browserFP", algorithm: "browser-fp-v1"}`                                                                  |
| `minCount`                                                            | k-anonymity threshold: values seen fewer than `minCount` times are folded into `otherCount`                                                                              |
| `cohorts[]`                                                           | Per OS: `os`, `sampleSize`, `shareUnique`, `simpson`, `entropyBits`                                                                                                      |
| `signals[]`                                                           | `signal` and, per OS, `byOs[]`: `sampleSize`, `successRate`, `distinctValues`, `shareUnique`, `simpson`, `entropyBits`, `smr`, `topValues[{label, count}]`, `otherCount` |
| `rules[]`                                                             | `ruleId`, `kind`, `severity` and, per OS, `byOs[{os, hits, sampleSize}]`                                                                                                 |

- `smr` is the single-measurement removal of plan §5.6: the share of uniquely identified browsers
  that stop being unique when the signal is removed. `simpson` is the unbiased estimator above.
  The dashboard's sample data uses reference implementations of both
  (`packages/report-ui/src/mock/metrics.ts`) that W5 can compare against.
- An anomaly is `{sessionId, observedAt, os, browser, kind, ruleId, severity, signals, params,
  summary}`; `sessionId` is a pseudonym, never an address.

## 7. Deployment settings (no domain hard-coded)

| Variable                     | Purpose                                             | Default                                    |
| ---------------------------- | --------------------------------------------------- | ------------------------------------------ |
| `NUNCHI_DEMO_PUBLIC_ORIGIN`  | Absolute URLs in share links and Open Graph tags    | the page's own origin                      |
| `NUNCHI_DEMO_API_BASE`       | Server API base (section 2); empty uses sample data | empty                                      |
| `NUNCHI_DEMO_SOURCE_URL`     | "Read the server code" link                         | `github.com/nunchi-dev/nunchi` server tree |
| `NUNCHI_DEMO_SAMPLE_PERSONA` | Sample browser shown without an API                 | `windows-chrome`                           |

The build pre-renders share pages (`/s/<lang>/<os>-<bucket>/`) and Open Graph images
(`/og/<os>-<bucket>.png`), so a static host serves link previews without server code.
