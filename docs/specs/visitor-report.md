# Visitor report specification

The visitor report is what the public demo shows a visitor about their own session: what the
network and the browser revealed, what the analysis concluded and why, how unique the visitor is,
and what other services' fingerprinting algorithms compute from the same evidence. The demo API
returns it from `GET /v1/report` ([demo API](demo-api.md)). Schema:
[`schemas/visitor-report.schema.json`](../../schemas/visitor-report.schema.json). Example:
[`schemas/examples/visitor-report.example.json`](../../schemas/examples/visitor-report.example.json).

| Part                     | Producer                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| Envelope, `storage`      | Capture server (track W3), which assembles the report                                    |
| `network`                | Capture server and the DNS and STUN probes (W3, W4)                                      |
| `browser`                | Capture server from the SDK payload, with derivations of the analysis pipeline (W3, W5)  |
| `verdicts`, `uniqueness` | Analysis pipeline (W5)                                                                   |
| `adapters`               | Service fingerprint adapters (W9); network entries come from W3's `derived/network.json` |

## Lifecycle and format

- One report per session, built from the session's [evidence bundle](evidence-bundle.md) and kept
  no longer than the bundle. `DELETE /v1/report` deletes both.
- Layers arrive at different times: `network` with the first request, `browser` after the SDK
  payload, then `verdicts`, `uniqueness` and `adapters` together after analysis. A layer is `null`
  until it is produced, and apart from `uniqueness` it never returns to `null` within the session.
  Clients poll until no layer but `uniqueness` is `null` and `analysis` is `current`
  ([demo API](demo-api.md#get-v1report)).
- New evidence of the session, such as the payload of a reload, retires its analysis. The report
  keeps showing that analysis until the next one, and its `analysis` says so: `previous`. A client
  that shows its layers says that they come from before the newest evidence.
- `uniqueness` stays `null` after analysis when there is too little to compare: the dataset holds
  fewer than 10 other browser instances of the visitor's OS family, or the session has no browser
  signals. It also stays `null` when the session was analysed while the dataset was still being
  measured, after the analysis pipeline started without one or lost the capture server for a while:
  figures over a part of it would be wrong. Once `analysis` is `current`, a client therefore shows a
  `null` as "not enough data yet" instead of waiting for it.
- The API's JSON need not be canonical. Parts of a report sealed into an evidence bundle follow the
  bundle's canonical JSON (RFC 8785: keys sorted by UTF-16 code units, no insignificant
  whitespace, numbers in ECMAScript `Number#toString` form), like every derived file. Parts that
  depend on the dataset, such as `uniqueness`, are never sealed: the server keeps them in its
  index.

## Envelope

| Field                                                      | Meaning                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reportVersion`                                            | Format version (1).                                                                                                                                                                                                                                                                        |
| `sessionId`                                                | Public session id (`sid`, `s_…`), the same as in the collect payload and the evidence bundle, which a visitor can quote. The `nunchi_sid` cookie holds a separate 256-bit secret token: the API finds the session by that token only, and it never appears in a response body or a bundle. |
| `generatedAt`                                              | When the server assembled this report.                                                                                                                                                                                                                                                     |
| `registryVersion`, `consentLevel`                          | As in the [collect payload](collect-payload.md): the registry the collectors followed and the highest consented tier.                                                                                                                                                                      |
| `source`                                                   | `live` for a report derived from this session. `sample` marks generated demo data: the API never returns it, the demo's offline sample source does, and the page then says so.                                                                                                             |
| `algorithms`                                               | Versions of the algorithms behind the layers, keyed by output: `verdicts` (`verdicts-v1`), `uniqueness` (`visitor-uniqueness-v1`), `units` (`units-browser-instance-v1`). A key appears with its layer.                                                                                    |
| `analysis`                                                 | Which analysis `verdicts`, `uniqueness` and `adapters` come from: `none` (there is none yet), `previous` (one of earlier evidence of this visit, and a newer one is due) or `current` ([lifecycle](#lifecycle-and-format)).                                                                |
| `network`, `browser`, `verdicts`, `uniqueness`, `adapters` | The layers below; `null` while pending ([lifecycle](#lifecycle-and-format)).                                                                                                                                                                                                               |
| `storage`                                                  | What the server keeps about the visitor: this session beyond the page view, and earlier contributions (see [storage state](#storage-state)).                                                                                                                                               |
| `evidence`                                                 | `merkleRoot` and number of `files` of the session's evidence bundle; `null` while the bundle is being written.                                                                                                                                                                             |

Algorithm ids follow the evidence bundle's rule `<name>-v<N>`: frozen once released on `main`, and
any change of output ships as a new `N`. Adapter ids are algorithm ids themselves.

## Observed values

Each value in `network` and `browser` is either `{"status": "ok", "value", "signals"}` or
`{"status": "missing", "reason", "signals", "detail"?}`. `signals` lists the registry ids the value
came from, so the page can show every number with its collector and tier. `detail` is an English
sentence a client may show as it is, for example "The browser has not reported ICE candidates
yet."; the `detail` of an adapter's missing input is a code instead
([missing inputs](#missing-inputs)). Missing reasons:

| `reason`      | Meaning                                                                           |
| ------------- | --------------------------------------------------------------------------------- |
| `unsupported` | The browser lacks the API.                                                        |
| `blocked`     | The browser, an extension or a privacy setting blocked the measurement.           |
| `consent`     | The signal's tier is above the consented tier.                                    |
| `unavailable` | The deployment cannot observe it, for example the TCP SYN behind a load balancer. |
| `error`       | The measurement failed; `detail` may say how.                                     |

OS families are the environment-spec families `windows`, `macos`, `linux`, `android`, `ios`,
`ipados`, `chromeos`, plus `other` for anything else or unknown. iPadOS in desktop mode reports
macOS and is counted as `macos`. Countries are ISO 3166-1 alpha-2 codes in upper case.

### Network layer

| Value    | Fields                                                                                                                                                                                                                                                                                                                                                    |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ip`     | `address` (IPv4 or IPv6 literal), `version`, `asn`, `asOrg`, `country`, `connection` (`residential`, `mobile`, `business`, `datacenter`, `vpn`, `tor` or `unknown`); `attribution`, the credits the configured IP data sources require (`text`, `url`, SPDX `license`; for example DB-IP Lite under CC BY 4.0), which clients show with the network layer |
| `tls`    | `ja4`; `ja3` (`null` when not computed); highest offered `version`; `cipherSuites` and `extensions` counted without GREASE; `alpn`; `postQuantum` (a hybrid key share was offered); `family`, the closest known client stack                                                                                                                              |
| `http2`  | `akamai`, the Akamai HTTP/2 string `SETTINGS\|WINDOW_UPDATE\|PRIORITY\|pseudo-header order`, which clients may parse; `family`                                                                                                                                                                                                                            |
| `tcp`    | `ja4t` (`null` when JA4+ is not enabled); `ttl` as received and the inferred `initialTtl` (64, 128 or 255); `mss`; `windowSize`; `osGuess` (OS family or `unknown`); `p0f`, the matched signature label or `null`                                                                                                                                         |
| `dns`    | `resolver`, the address that queried the authoritative server; its `asOrg` and `country`; `operator` of a known public resolver, else `null`; `ecsSubnet`, the EDNS Client Subnet its query carried, unauthenticated; `dnssecValidating`. All from the first query (`seq` 1); `missing` when the queries came from several operators (below)              |
| `webrtc` | `publicIp`, the server-reflexive address from the STUN server (`null` when none was gathered); `matchesHttpIp`, whether that is the address of the requests (`null` without one of their family, IPv4 or IPv6, to compare); `localCandidates` (`mdns`, `private-ip` or `none`)                                                                            |

DNS observations are not authenticated: anyone who saw a probe name in plaintext can send more
queries for it, with any ECS. So `dns` comes from the first query (`seq` 1 of its instance), and
its `country` only when every query network has the same one. `ecsSubnet` is what that query
carried: evidence that its sender chose and nobody authenticated, never the visitor's network.

The value is `missing` with reason `unavailable` and a `detail` sentence when the visitor's
resolver cannot be told apart:

- the queries came from several operators (resolver networks of different ASNs, a network of
  unknown ASN counting on its own), or
- a DNS query was not recorded, so the visitor's may be the one left out: the session has a DNS
  observation of type `refused`, or its bundle counts dropped DNS observations
  (`network/dropped.json`, [evidence bundle](evidence-bundle.md#records)).

The `dns-country-vs-ip` rule gives no verdict in the same cases.

### Browser layer

| Value          | Fields                                                                                                                                                                                                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment`  | `userAgent`; `browser` (name and major version from the User-Agent and UA Client Hints); `os`; `languages`; `timeZone`; `screen` and `availableScreen` as `[width, height]` in CSS pixels; `devicePixelRatio`; `hardwareConcurrency` and `deviceMemory` (`null` where not exposed) |
| `fonts`        | `detected` families out of the `tested` candidates                                                                                                                                                                                                                                 |
| `gpu`          | WebGL unmasked `vendor` and `renderer`; `webgpu` adapter `vendor` and `architecture`, or `null`; `software` when a software rasterizer replaces the GPU                                                                                                                            |
| `canvas`       | `hash`, the SHA-256 of the reference variant's PNG bytes; number of `variants`; `noise`: `none`, `per-call`, `per-site` or `unknown`                                                                                                                                               |
| `audio`        | `sumAbs`, the classic compressor sum; `pcmSha256`, the blob address of the samples; `cpuClass` (`x86-nofma`, `x64-fma`, `arm-neon` or `unknown`); `stableAcrossRuns`                                                                                                               |
| `systemColors` | Computed `colors` of the CSS system color keywords, out of `tested` keywords                                                                                                                                                                                                       |

## Verdicts

Three verdicts, `bot`, `spoofing` and `privacy`, produced by `verdicts-v1` from the consistency
rules of plan §5.7 and three indicators (suites `derive-v2` to `derive-v4`), or by `verdicts-v2`
from rule set `rules-v2`, which adds 25 rules and four indicators (suite `derive-v5`). Each has an `outcome`, a `confidence`, `labels` and
`evidence`.

| `outcome`      | Bot and spoofing                                                            | Privacy                               |
| -------------- | --------------------------------------------------------------------------- | ------------------------------------- |
| `detected`     | Any `high` hit, or at least two `medium` hits                               | Any hit                               |
| `suspected`    | One `medium` hit, or at least two `low` hits                                | —                                     |
| `not-detected` | At least one rule of the verdict was evaluated and the hits stay below that | Evaluated without hits                |
| `unknown`      | Every rule of the verdict was skipped                                       | Every rule of the verdict was skipped |

`confidence` is `null` in `verdicts-v1` and `verdicts-v2`: calibrated confidence needs measured
false-positive rates and comes with a later version.

### Evidence

Evidence items are ordered by severity (`high` first), then `ruleId`.

| Field      | Meaning                                                                                                                                                                                                                                                                                                                                                                     |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ruleId`   | Stable id of the rule or indicator. It never carries a version; the implementation is `rule-<ruleId>-v<N>` in the bundle's `algorithms`.                                                                                                                                                                                                                                    |
| `finding`  | The specific contradiction, unique across all rules. Display texts key on `finding`, then fall back to `ruleId`, then to `summary`.                                                                                                                                                                                                                                         |
| `severity` | `info`, `low`, `medium` or `high`.                                                                                                                                                                                                                                                                                                                                          |
| `signals`  | Registry ids the rule compared. Network adapter outputs map to their signal: JA3, JA4 and PeetPrint to `net.tls.clienthello`, Akamai to `net.http2.frames`, JA4T and p0f to `net.tcp.syn`, JA4H to `net.http.headers`.                                                                                                                                                      |
| `params`   | The compared values, with camelCase keys. Values are strings, numbers, booleans, `null`, or arrays of strings or of numbers. `*Country` values are country codes; `*Os` values are OS families, except `tcpOs`, which is `windows`, `unix` or `other`. A string longer than 256 characters is cut to its first 255, followed by `…`, and an array keeps its first 64 items. |
| `summary`  | An English sentence versioned with the verdict algorithm; a display fallback only.                                                                                                                                                                                                                                                                                          |

Rule and finding ids are frozen once on `main`, like algorithm ids; the analysis tests assert the
list. A new finding is a compatible addition; a renamed one is a new id.

| `ruleId`                          | Severity | Verdict                           | Findings                                                                                                              | `params`                                                                                                                                                                                    |
| --------------------------------- | -------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ua-vs-platform`                  | high     | spoofing                          | `ua-os-vs-platform`                                                                                                   | `uaOs`, `platformOs`[], `source`                                                                                                                                                            |
| `ua-vs-tls-client`                | high     | bot                               | `chromium-without-grease`                                                                                             | `uaBrowser`                                                                                                                                                                                 |
| `ua-version-vs-features`          | medium   | spoofing                          | `ua-newer-than-features`, `ua-older-than-features`                                                                    | `uaMajor`, `engine`, `maxMajor` and `absentFeature`, or `minMajor` and `presentFeature`                                                                                                     |
| `ua-chrome-without-pq`            | low      | spoofing                          | `pq-key-share-missing`                                                                                                | `uaVersion`                                                                                                                                                                                 |
| `h2-order-vs-engine`              | medium   | spoofing                          | `h2-pseudo-header-order`                                                                                              | `engine`, `observed`, `expected`[]                                                                                                                                                          |
| `tcp-ttl-os-vs-ua`                | medium   | spoofing                          | `tcp-ttl-mismatch`                                                                                                    | `tcpOs`, `ttl`, `initialTtl`, `uaOs`                                                                                                                                                        |
| `small-mss-datacenter`            | medium   | privacy                           | `tunnel-from-hosting`: an MSS below 1400 from a hosting network                                                       | `mss`, `hosting` (boolean), `asnType`?, `asOrg`?                                                                                                                                            |
| `timezone-vs-geoip`               | low      | privacy                           | `timezone-mismatch`: the IP's country does not use the browser's time zone (IANA tzdata, 2025c in v1)                 | `timeZone`, `timeZoneCountries`[], `ipCountry`                                                                                                                                              |
| `accept-language-vs-languages`    | medium   | spoofing                          | `language-mismatch`                                                                                                   | `httpPrimary`, `jsPrimary`                                                                                                                                                                  |
| `webrtc-ip-vs-http-ip`            | medium   | privacy                           | `srflx-differs`                                                                                                       | `httpIp`, `srflx`[]                                                                                                                                                                         |
| `dns-country-vs-ip`               | low      | privacy                           | `dns-country-mismatch`                                                                                                | `resolverCountry`, `ipCountry`                                                                                                                                                              |
| `cross-context`                   | high     | spoofing                          | `context-mismatch`, `clean-frame-mismatch` (a clean child frame reports other values)                                 | `fields`[], `contexts`[] (`context-mismatch` only)                                                                                                                                          |
| `webgl-renderer-vs-ua`            | high     | spoofing, or bot for two findings | `apple-gpu-off-apple`, `direct3d-off-windows`, `metal-off-apple` (spoofing); `software-renderer`, `virtual-gpu` (bot) | `renderer`, `uaOs`, `gpuVendor`, `backend`                                                                                                                                                  |
| `webgpu-vs-webgl-vendor`          | medium   | spoofing                          | `gpu-vendor-mismatch`                                                                                                 | `webglVendor`, `webgpuVendors`[]                                                                                                                                                            |
| `fonts-vs-os`                     | medium   | spoofing                          | `foreign-fonts`                                                                                                       | `uaOs`, `missing`[], `unexpected`[]                                                                                                                                                         |
| `cpu-arch-vs-uach`                | high     | spoofing                          | `cpu-arch-mismatch`                                                                                                   | `claimed`, `measured`                                                                                                                                                                       |
| `math-vs-engine`                  | medium   | spoofing                          | `math-engine-mismatch`                                                                                                | `uaEngine`, `signatureEngines`[]                                                                                                                                                            |
| `render-noise`                    | info     | privacy                           | `noise-detected`                                                                                                      | `scope` (`per-call`, `per-site` or `unknown`), `runs`, `indicators`[]                                                                                                                       |
| `screen-geometry`                 | medium   | spoofing                          | `screen-geometry-impossible`                                                                                          | `problems`[]                                                                                                                                                                                |
| `screen-vs-device-model`          | medium   | spoofing                          | `device-geometry-impossible`                                                                                          | `model`, `screen`[], `pixelRatio`                                                                                                                                                           |
| `voices-vs-os`                    | medium   | spoofing                          | `apple-voices`, `windows-voices`                                                                                      | `uaOs`, `voices`[]                                                                                                                                                                          |
| `codecs-vs-os`                    | low      | spoofing                          | `codec-impossible`                                                                                                    | `uaOs`, `checked`[], `impossible`[]                                                                                                                                                         |
| `automation-traces`               | high     | bot                               | `automation-detected`                                                                                                 | `indicators`[] (`webdriver`, `webdriver-redefined`, `headless-user-agent`, `automation-globals`, `automation-document-markers`, `notification-permission-mismatch`), `token`?, `markers`[]? |
| `bot-behavior`                    | medium   | bot                               | `bot-behavior`                                                                                                        | `indicators`[] (`untrusted-events` in v1), `untrustedEvents`, `untrustedTypes`[]                                                                                                            |
| `css-vs-js`                       | high     | spoofing                          | `css-js-mismatch`                                                                                                     | `compared`[], `mismatched`[]                                                                                                                                                                |
| `datacenter-ip` (indicator)       | medium   | bot                               | `hosting-asn`, when `hosting` is true                                                                                 | `hosting` (boolean), `asnType`?, `asOrg`?                                                                                                                                                   |
| `anonymizer-ip` (indicator)       | info     | privacy                           | `tor-exit`, `vpn-list`, `proxy-list`: the first list matched in that order                                            | `lists`[] (every list matched: `proxy`, `tor`, `vpn`, sorted), `asOrg`?                                                                                                                     |
| `tampered-getters` (indicator)    | info     | privacy                           | `getters-replaced`: JavaScript replaced native getters or methods, as privacy extensions do                           | `tampered`[]                                                                                                                                                                                |
| `ua-vs-uach-brands`               | high     | spoofing                          | `uach-on-non-chromium`, `uach-version-mismatch`                                                                       | `engine`, or `uaMajor` and `brandMajor`                                                                                                                                                     |
| `uach-mobile-vs-ua`               | medium   | spoofing                          | `uach-mobile-mismatch`                                                                                                | `uaMobile`, `uachMobile`                                                                                                                                                                    |
| `sec-ch-ua-vs-js`                 | high     | spoofing                          | `sec-ch-ua-mismatch`                                                                                                  | `headerOnly`[], `jsOnly`[]                                                                                                                                                                  |
| `http-ua-vs-js-ua`                | high     | spoofing                          | `http-ua-differs`                                                                                                     | none                                                                                                                                                                                        |
| `vendor-vs-engine`                | high     | spoofing                          | `vendor-mismatch`                                                                                                     | `engine`, `expected`, `observed`                                                                                                                                                            |
| `product-sub-vs-engine`           | high     | spoofing                          | `product-sub-mismatch`                                                                                                | `engine`, `expected`, `observed`                                                                                                                                                            |
| `oscpu-vs-engine`                 | high     | spoofing                          | `oscpu-outside-gecko`, `oscpu-os-mismatch`                                                                            | `engine`, or `oscpuOs` and `uaOs`                                                                                                                                                           |
| `chromium-apis-vs-engine`         | high     | spoofing                          | `chromium-only-api`                                                                                                   | `engine`, `apis`[]                                                                                                                                                                          |
| `touch-vs-mobile-ua`              | medium   | spoofing                          | `mobile-without-touch`                                                                                                | `uaOs`, `maxTouchPoints`                                                                                                                                                                    |
| `pointer-vs-mobile-ua`            | low      | spoofing                          | `mobile-with-fine-pointer`                                                                                            | `uaOs`                                                                                                                                                                                      |
| `dpr-vs-css-resolution`           | medium   | spoofing                          | `dpr-resolution-mismatch`                                                                                             | `devicePixelRatio`, `resolutionDppx`                                                                                                                                                        |
| `color-depth-vs-css`              | low      | spoofing                          | `color-depth-mismatch`                                                                                                | `colorDepth`, `colorBits`                                                                                                                                                                   |
| `headless-uach-brand`             | medium   | bot                               | `headless-brand`                                                                                                      | `brands`[]                                                                                                                                                                                  |
| `h2-window-vs-engine`             | medium   | spoofing                          | `h2-window-mismatch`                                                                                                  | `engine`, `expected`, `observed`                                                                                                                                                            |
| `tls-grease-vs-engine`            | medium   | bot                               | `gecko-with-grease`                                                                                                   | `engine`                                                                                                                                                                                    |
| `sec-fetch-missing`               | medium   | bot                               | `sec-fetch-missing`                                                                                                   | `engine`                                                                                                                                                                                    |
| `client-hints-missing`            | medium   | bot                               | `client-hints-missing`                                                                                                | `uaMajor`                                                                                                                                                                                   |
| `pdf-viewer-vs-plugins`           | medium   | bot                               | `pdf-plugins-mismatch`                                                                                                | `pdfViewerEnabled`, `plugins`                                                                                                                                                               |
| `chrome-object-missing`           | medium   | bot                               | `chrome-object-missing`                                                                                               | none                                                                                                                                                                                        |
| `touch-points-vs-any-pointer`     | low      | spoofing                          | `touch-pointer-mismatch`                                                                                              | `maxTouchPoints`, `anyPointerCoarse`                                                                                                                                                        |
| `orientation-vs-screen`           | low      | spoofing                          | `orientation-mismatch`                                                                                                | `orientationType`, `width`, `height`                                                                                                                                                        |
| `uach-model-vs-platform`          | low      | spoofing                          | `model-outside-android`                                                                                               | `platform`, `model` (boolean)                                                                                                                                                               |
| `frozen-ua-tokens`                | medium   | spoofing                          | `unreduced-user-agent`                                                                                                | `uaMajor`, `uaOs`, `tokens`[]                                                                                                                                                               |
| `tcp-timestamps-vs-os`            | low      | spoofing                          | `tcp-timestamps-on-windows`, `tcp-timestamps-missing`                                                                 | `uaOs`, `timestamps` (boolean)                                                                                                                                                              |
| `uach-brand-versions`             | medium   | spoofing                          | `no-grease-brand`, `full-version-mismatch`                                                                            | `brands`[]                                                                                                                                                                                  |
| `standardized-values` (indicator) | info     | privacy                           | `rfp-standard-values`: values that Firefox resistFingerprinting standardizes                                          | `indicators`[] (`webgl-renderer-mozilla`, `screen-is-viewport`, `utc-timezone`, `standard-core-count`, `no-speech-voices`)                                                                  |
| `software-hints` (indicator)      | info     | none                              | `software-detected`: fonts of Microsoft Office, Adobe or Hancom Office, or Windows 11                                 | `hints`[] (`microsoft-office`, `adobe`, `hancom-office`, `windows-11`), `fonts`[]                                                                                                           |
| `vm-rdp-emulator` (indicator)     | info     | bot                               | `virtual-environment`                                                                                                 | `renderer`, `gpuVendor`, `kinds`[] (`virtual-machine`, `remote-desktop`, `emulator`)                                                                                                        |
| `antidetect-signals` (indicator)  | info     | spoofing                          | `layer-contradictions`: contradictions in two or more layers that anti-detect browsers rewrite                        | `layers`[], `rules`[]                                                                                                                                                                       |

The rules from `ua-vs-uach-brands` on are in `rules-v2` only ([rules.md](../../analysis/docs/rules.md#rule-set-rules-v2)).
`[]` marks an array and `?` an optional parameter. The `bot-behavior` indicators
`clicks-without-movement` and `straight-movement` are reserved for a later version, which needs the
pointer events as a blob.

### Labels

`labels` name tools or techniques the evidence points to:

| Label                | Set when                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `webdriver`          | `automation-traces` with the `webdriver` indicator                                                                                                           |
| `headless-chrome`    | `automation-traces` with the `headless-user-agent` indicator, or `headless-uach-brand` (`verdicts-v2`)                                                       |
| `datacenter`         | `datacenter-ip`                                                                                                                                              |
| `virtual-machine`    | `vm-rdp-emulator` with `virtual-machine` in `kinds` (`verdicts-v2`)                                                                                          |
| `remote-desktop`     | `vm-rdp-emulator` with `remote-desktop` in `kinds` (`verdicts-v2`)                                                                                           |
| `emulator`           | `vm-rdp-emulator` with `emulator` in `kinds` (`verdicts-v2`)                                                                                                 |
| `vpn`                | `anonymizer-ip` with `vpn` in `lists`, or `small-mss-datacenter`                                                                                             |
| `proxy`              | `anonymizer-ip` with `proxy` in `lists`, or `webrtc-ip-vs-http-ip`                                                                                           |
| `tor`                | `anonymizer-ip` with `tor` in `lists`                                                                                                                        |
| `brave-farbling`     | `render-noise` while `env.privacy-traces` reports Brave                                                                                                      |
| `firefox-fpp`        | `render-noise` on Gecko with `scope` `per-site`, unless `firefox-rfp` is set                                                                                 |
| `firefox-rfp`        | `standardized-values` (`verdicts-v2`)                                                                                                                        |
| `safari-afp`         | `render-noise` on WebKit                                                                                                                                     |
| `antidetect-browser` | At least two `high` spoofing hits among `cross-context`, `css-vs-js`, `cpu-arch-vs-uach` and `webgl-renderer-vs-ua`, or `antidetect-signals` (`verdicts-v2`) |

Labels come in the order of this table.

## Uniqueness

How unique the visitor's fingerprint is among the browsers of the same OS family
(`visitor-uniqueness-v1`). The layer needs at least 10 browser instances in that cohort besides the
visitor's own, as `cohorts[]` does: among fewer, the figures would tell the visitor about single
contributors, signal by signal.

| Field                   | Meaning                                                                                                                                                                                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fingerprint`           | Identifier layer compared: `browserFP`, `deviceFP` or `networkFP` (plan §5.4).                                                                                                                                                                                        |
| `algorithm`             | Algorithm id of that layer, for example `browser-fp-v1`.                                                                                                                                                                                                              |
| `os`                    | The visitor's cohort: their OS family.                                                                                                                                                                                                                                |
| `unit`, `window`        | Counting unit `browser-instance`, counted once per `window` (`from`, `to` inclusive, `days`), as in [deduplication](dedup.md#5-unit-of-counting-in-analysis). Dates are UTC: the window runs from 00:00Z on `from` to the end of `to`, so `days` = `to` − `from` + 1. |
| `sampleSize`, `matches` | N, the browser instances in the cohort (at least 10), and k, those with exactly the visitor's fingerprint. Both leave out the visitor's own instance when it is in the data.                                                                                          |
| `oneIn`                 | (N + 1) / (k + 1), exact: with the visitor added, one browser in that many shares the fingerprint. Clients round it for display and always show N with it.                                                                                                            |
| `dataset`               | `label` and `origin` of the data compared against: `synthetic`, `lab` or `opt-in`. Visitors who did not opt in are never part of it.                                                                                                                                  |
| `cohorts[]`             | Every OS cohort with at least 10 browser instances (the default `minCount` of the report statistics; the report is public): `os`, `sampleSize`, the unbiased Simpson index `simpson` = Σnᵢ(nᵢ−1)/N(N−1) and `shareUnique`.                                            |
| `rarestSignals[]`       | For every measured signal, `oneIn` = (N + 1) / (kₛ + 1), where kₛ counts the cohort's browsers sharing the visitor's value of that signal; rarest first, then by signal id.                                                                                           |

`oneIn` is the only figure about the visitor. `1 / simpson`, which the analysis package names
`simpsonOneIn`, describes the cohort: a random pair of browsers shares a fingerprint once in that
many pairs. It must never be presented as "you are one in X".

## Service fingerprints

`adapters[]` lists what other fingerprinting algorithms compute from the same evidence (plan §5.8),
in this order: client libraries, network fingerprints, then research models, grade B before C.

| Field        | Meaning                                                                                                                                                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`         | Algorithm id `<name>-v<N>`; display texts key on `<name>`.                                                                                                                                                                                             |
| `target`     | `service`; `version`, the reproduced library version or the research a model follows (for network entries the algorithm id); `license` of the reproduced code or `null`; `source`, a package (`npm:<name>@<version>`), repository, publication or URL. |
| `fidelity`   | `A`: exact reproduction of a public algorithm, checked against golden vectors. `B`: a hash of a vendor's measurement set as research published it. `C`: a model of a vendor's observed matching behaviour.                                             |
| `layer`      | `client` or `network` for grade A, `model` for B and C.                                                                                                                                                                                                |
| `value`      | The computed identifier; `null` exactly when an input is missing.                                                                                                                                                                                      |
| `missing[]`  | Inputs the adapter needed and did not get (below).                                                                                                                                                                                                     |
| `components` | The named inputs of the value (below); empty for network entries.                                                                                                                                                                                      |
| `notes[]`    | English notes of the producer. B and C always carry theirs.                                                                                                                                                                                            |

| Layer   | Grade | Ids                                                                                                                                |
| ------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------- |
| client  | A     | `fingerprintjs-v1`, `thumbmarkjs-v1`, `clientjs-v1` (`creepjs-v1` is reserved)                                                     |
| network | A     | `ja4-v1`, `akamai-h2-v1`, `ja3-v1`, `ja3n-v1`, `peetprint-v1`, `p0f-v1`, then `ja4t-v1` and `ja4h-abc-v1` when JA4+ is enabled     |
| model   | B     | `fingerprint-pro-model-v1`, `signifyd-model-v1`, `akamai-bot-manager-model-v1`, `human-security-model-v1`, `sift-science-model-v1` |
| model   | C     | `fingerprint-pro-matching-v1`                                                                                                      |

- Network entries copy the capture server's `derived/network.json` ([evidence bundle](evidence-bundle.md)),
  so the capture server stays the only producer of their values. A method the deployment does not
  run has no entry: JA4T and JA4H (FoxIO License 1.1) appear only when JA4+ is enabled. An enabled
  method without a value is listed with `value: null` and a `missing` item.
- B and C are research models, never the vendor's identifier. Their notes say so
  (`upper-bound model, not a real vendor ID`, `behaviour model of observed matching, not a real
  vendor ID`), and clients show their own fixed disclaimer next to every B and C value. Grade D, a
  vendor's real identifier, is never produced.

### Missing inputs

Each `missing` item is `{signal, reason, detail, field?, component?}`: the registry signal, the
reason in the report vocabulary above, the adapter's own reason in `detail`, and optionally the raw
`field` that was absent and the `component` or measurement that needed it.

A feature the browser lacks is a value, not a gap. Fidelity-A adapters use the reproduced
library's own fallback for it (FingerprintJS `audio: -2`); the research models record the
measurement or fingerprint attribute as `undefined` (`{"$js": "undefined"}`) and still compute the
value. Consent, plan and other skips, values the deployment did not collect, identifiers it did not
issue, and missing inputs of the matching policy (IP, first-party id, private mode) stay gaps; an
undetermined private-mode verdict (`privateMode: null`) is neither a gap nor a detection. For
example the matching model (C) needs the long-lived first-party id, which only visitors who
contribute receive: without it the entry has `value: null` and a gap with `detail` `not-issued`,
`field` `firstPartyId` and `component` `cookie`.

| Adapter reason (`detail`)                                                                                                         | `reason`      |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `skipped:consent`, `skipped:permission`                                                                                           | `consent`     |
| `skipped:unsupported`                                                                                                             | `unsupported` |
| `not-collected`, `not-computed`, `not-issued`, `raw-version:<v>`, other `skipped:` reasons, `blob-missing` of a blob not received | `unavailable` |
| `failed:…`, `malformed`, `field-missing`, `variant-missing`, `blob-missing` of a rejected or undeclared blob                      | `error`       |

- `raw-version:<v>`: the record carries registry version `<v>` of the signal, and the adapter reads
  another version. For example, version 1 of `env.navigator` lists the plugins by name, while the
  adapters read the plugin objects of version 2.
- `malformed`: the raw value does not have the shape the adapter expects, such as a missing nested
  key, `null` where an object belongs, a number beyond the range of a double, or a broken `$js` tag.
- `field-missing`: the record has no field that the adapter reads; `field` is its path.
- `variant-missing`: a list of variants in the record lacks the one the adapter needs; `field` names
  the list and the variant, for example `offers[datachannel-av]`.
- `blob-missing`: the record points to a blob that the evidence bundle lists in its manifest's
  `missingBlobs`; `field` is its SHA-256. The `reason` follows the entry's: `unavailable` for
  `not-received` (the upload never came, so collection stopped short; nothing failed), and `error`
  for `rejected` (the server refused the upload). A digest that is neither in the bundle nor in
  `missingBlobs` is `blob-missing` too, with `reason` `error`: the record names a blob that its
  payload did not declare. It is a gap of that one input and never makes the bundle unreadable
  ([evidence bundle](evidence-bundle.md#records)).

### Components

`components` maps each component or measurement name to its value as the adapter used it.

- JavaScript values that JSON cannot carry are tagged objects, and an object never uses `$js` as a
  member name otherwise:

  | Value                                             | Encoding                                                                     |
  | ------------------------------------------------- | ---------------------------------------------------------------------------- |
  | `undefined`                                       | `{"$js": "undefined"}`                                                       |
  | `NaN`, `Infinity`, `-Infinity`, `-0`              | `{"$js": "number", "v": "NaN"}` and likewise                                 |
  | Typed array                                       | `{"$js": "Float32Array", "v": [1, "Infinity"]}`; special elements as strings |
  | Host object                                       | `{"$js": "object", "v": "WebGLBuffer"}` (the constructor name)               |
  | Thrown error                                      | `{"$js": "error", "name": "TypeError", "message": "…"}`                      |
  | String that is not well-formed (a lone surrogate) | `{"$js": "string", "v": [97, 55357]}`, its UTF-16 code units                 |

- A value whose canonical JSON exceeds 256 bytes is replaced by `{"$digest", "bytes"}`. The canonical
  JSON is that of the tag-encoded value, in the analysis package's `canonical-json-v1`; `bytes` is
  its size and `$digest` the lowercase hex of the first 16 bytes of SHA-256(adapter id ‖ 0x00 ‖
  that canonical JSON). The full value stays in the evidence and can be recomputed. An object never
  uses `$digest` as a member name otherwise: an adapter treats a raw value that holds an object
  with a `$digest` member as malformed for its field.

## Storage state

A visit's data is kept for at most one hour, long enough to build the report and run a re-visit
test, and then deleted. Only a visitor who opts in to the research dataset has it kept longer, for
30 days. A contribution outlives its session cookie, so the state also lists what the visitor
contributed on earlier visits, found through the visitor cookie that opting in sets. Opting out
withdraws all of it, and deleting removes everything at once
([demo API](demo-api.md#put-v1reportcontribution)).

| Field                  | Meaning                                                                                                                                                                                                                                            |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stored`               | Anything about this session, or an earlier contribution of this visitor, is kept on the server. True after a visit until the data is deleted.                                                                                                      |
| `contributing`         | This session is in the research dataset (`PUT /v1/report/contribution`).                                                                                                                                                                           |
| `retainUntil`          | When the server deletes the session's data: one hour after the visit, or 30 days after opting in. Set whenever `stored` is true, else `null`.                                                                                                      |
| `revisitTest`          | The open re-visit test, `{testId, createdAt, expiresAt}`, or `null`. A test expires 15 minutes after it starts, or earlier with the visit's data.                                                                                                  |
| `earlierContributions` | Sessions the visitor contributed on earlier visits and that are still in the research dataset: `sessions`, their number without the current one, and `retainUntil`, when the last of them is deleted. `null` when the visitor cookie reaches none. |

When `stored` is false, `contributing` is false and `retainUntil`, `revisitTest` and
`earlierContributions` are `null`: nothing is kept at all.

## Re-visit result

`GET /v1/revisit-tests/{testId}/result` compares the calling session with the one a re-visit test
saved (plan §5.5) and answers `$defs/revisitResult`; example:
[`schemas/examples/revisit-result.example.json`](../../schemas/examples/revisit-result.example.json).
In version 1 the capture server compares identifier layers itself (`revisit-layers-v1`, defined
by the analysis pipeline). The test saves, for 15 minutes, only each layer's algorithm, missing
components and value, and each signal's L1 hash with its normalization and version; no raw values.

| Field                                | Meaning                                                                                                                                                                                                                       |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `algorithm`                          | Comparison algorithm, `revisit-layers-v1`.                                                                                                                                                                                    |
| `layers`                             | `browserFP`, `deviceFP` and `networkFP`: `same` or `different` when both visits used the same algorithm and lack the same components, else `unknown`.                                                                         |
| `outcome`                            | `same-visitor` when `browserFP` is `same`; otherwise `probable-link` when `deviceFP` is `same`; otherwise `new-visitor`.                                                                                                      |
| `score`, `thresholds`                | Matching score and the thresholds τ_low and τ_high of a score-based comparison (`match-v0`, later); `null` in `revisit-layers-v1`.                                                                                            |
| `elapsedSeconds`                     | Time between the two visits.                                                                                                                                                                                                  |
| `changed`                            | What differs between the visits: `ip`, `ipPrefix`, `storageCleared`, `privateMode` (`null` while no collector estimates it), `userAgent`.                                                                                     |
| `matchedSignals`, `differingSignals` | Signals present in both visits whose L1 hash matched, with equal normalization and version, and those whose hash differed. Strongest first: descending entropy for the visitor's OS in the latest statistics, then signal id. |

Chrome's incognito window keeps the browser fingerprint (`same-visitor`). Safari's private
browsing, Firefox's private windows and Brave add canvas noise, which changes the browser layer
but keeps the device layer (`probable-link`). A VPN changes only the network layer; the address
change shows in `changed`.

## Versioning

`reportVersion` is bumped for incompatible changes. Until 1.0 the version-1 report may still gain
required fields, as the collect payload did. Rule, finding, label and adapter ids are frozen once on
`main`; additions are compatible, renames are not. The algorithms behind each layer are named in
`algorithms` and in the adapter ids.
