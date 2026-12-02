# Consistency rules (`rules-v1`)

The 25 rules of plan §5.7, run by suite `derive-v2` into `derived/anomalies.json` and available as
`nunchi_analysis.rules.evaluate(evidence)`. Each result has:

- `ruleId`: the rule's stable kebab-case id, frozen once on `main` like an algorithm id and used by
  the visitor report and report statistics; `ref` is its row in plan §5.7 (`R01` to `R25`); `algo`
  is the versioned implementation `rule-<ruleId>-v<N>`.
- `status`: `hit` (inputs contradict each other), `pass` (checked and consistent) or `skipped`
  (an input is missing, finding `missing-input`, or no reference data covers it, finding
  `no-reference`). A rule never passes silently on missing data.
- `finding`: a stable kebab-case code for the specific contradiction, unique across rules and
  frozen like `ruleId`. Interfaces localize messages by `finding`.
- `params`: structured values for the message (camelCase keys; strings, numbers, booleans, null
  or arrays of them). `*Country` values are ISO 3166-1 alpha-2, `*Os` values are OS families
  (`windows macos linux android ios ipados chromeos`). `explain(result)` gives English.
- `evidence`: every value the rule read, as `{signal, ctx, path, value}` where `path` is a JSON
  Pointer into the `SignalResult` (`/raw/platform`, `/rawRuns`) or, for `signal: "network"`, into
  the capture server's adapter outputs (`/ja4`).

Raw field names are listed in [W5-contract.md §5](../../docs/proposals/W5-contract.md). The
claimed user agent is `navigator.userAgent`, or the HTTP `User-Agent` when JavaScript did not run.
Thresholds and reference data (`reference-v1`) are part of the rule versions.

## Rules

| Ref | `ruleId`                       | Hits when                                                                                                                         | Findings                                                                                          | `params` of a hit                                               | Severity |
| --- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------- |
| R01 | `ua-vs-platform`               | UA OS incompatible with `navigator.platform` (`Win*`, `Mac*`, `iPhone/iPod`, `iPad`, `Linux*`) or UA-CH `platform`                | `ua-os-vs-platform`                                                                               | `uaOs`, `platformOs`[], `source`                                | high     |
| R02 | `ua-vs-tls-client`             | UA claims a Chromium browser, but neither cipher suites nor extensions carry GREASE (as curl, Go and Python stacks)               | `chromium-without-grease`                                                                         | `uaBrowser`                                                     | high     |
| R03 | `ua-version-vs-features`       | Claimed engine major ≥ 2 above the newest version lacking a reported-absent built-in, or ≥ 2 below one shipping a present one     | `ua-newer-than-features`, `ua-older-than-features`                                                | `engine`, `uaMajor`, `maxMajor`+`absentFeature` or `minMajor`+`presentFeature` | medium   |
| R04 | `ua-chrome-without-pq`         | Chromium ≥ 131 without X25519MLKEM768 (0x11EC); the enterprise policy that disables it causes the same, hence low                  | `pq-key-share-missing`                                                                            | `uaVersion`                                                     | low      |
| R05 | `h2-order-vs-engine`           | HTTP/2 pseudo-header order differs from the engine's: Blink `m,a,s,p`, Gecko `m,p,a,s`, WebKit `m,s,p,a` or `m,s,a,p`              | `h2-pseudo-header-order`                                                                          | `engine`, `observed`, `expected`[]                              | medium   |
| R06 | `tcp-ttl-os-vs-ua`             | Initial TTL (observed rounded up to 64/128/255) is not 128 for Windows or 64 for other OSes                                         | `tcp-ttl-mismatch`                                                                                | `tcpOs` (`windows`, `unix`, `other`), `ttl`, `initialTtl`, `uaOs` | medium   |
| R07 | `small-mss-datacenter`         | MSS < 1400 from an ASN of type `hosting`                                                                                          | `tunnel-from-hosting`                                                                             | `mss`, `asnType`, `asOrg` (when known)                          | medium   |
| R08 | `timezone-vs-geoip`            | `Intl` time zone differs from the IP's after alias normalization; neighbouring zones of one offset also differ, hence low         | `timezone-mismatch`                                                                               | `timeZone`, `ipTimeZone`, `ipCountry` (when known)              | low      |
| R09 | `accept-language-vs-languages` | Primary language of `Accept-Language` (by q-value) differs from that of `navigator.languages`                                    | `language-mismatch`                                                                               | `httpPrimary`, `jsPrimary`                                      | medium   |
| R10 | `webrtc-ip-vs-http-ip`         | No WebRTC server-reflexive address of the HTTP address's IP version equals the HTTP address                                       | `srflx-differs`                                                                                   | `httpIp`, `srflx`[]                                             | medium   |
| R11 | `dns-country-vs-ip`            | DNS resolver country differs from the IP country; public anycast resolvers can cause this, hence low                              | `dns-country-mismatch`                                                                            | `resolverCountry`, `ipCountry`                                  | low      |
| R12 | `cross-context`                | `userAgent`, `languages`, `hardwareConcurrency` or `timeZone` differ between execution contexts                                   | `context-mismatch`                                                                                | `field`, `contexts`[]                                           | high     |
| R13 | `webgl-renderer-vs-ua`         | Apple GPU off Apple OSes, Direct3D off Windows, Metal off Apple, a virtual GPU, or a software renderer in a non-headless UA        | `apple-gpu-off-apple`, `direct3d-off-windows`, `metal-off-apple`, `virtual-gpu`, `software-renderer` | `renderer`, `uaOs`, `gpuVendor`, `backend`                      | high     |
| R14 | `webgpu-vs-webgl-vendor`       | WebGL GPU vendor matches none of the WebGPU adapters' vendors; empty adapter info (Brave) is skipped                               | `gpu-vendor-mismatch`                                                                             | `webglVendor`, `webgpuVendors`[]                                | medium   |
| R15 | `fonts-vs-os`                  | The claimed OS's core font was probed but missing while a font exclusive to another OS was found                                  | `foreign-fonts`                                                                                   | `uaOs`, `missing`[], `unexpected`[]                             | medium   |
| R16 | `cpu-arch-vs-uach`             | UA-CH `architecture` differs from the architecture measured by the NaN sign byte of `engine.math`                                 | `cpu-arch-mismatch`                                                                               | `claimed`, `measured`                                           | high     |
| R17 | `math-vs-engine`               | The Math result signature belongs to another engine                                                                               | `math-engine-mismatch`                                                                            | `uaEngine`, `signatureEngines`[]                                | medium   |
| R18 | `render-noise`                 | Canvas runs differ, known-answer pixels deviate, the cross-site render differs, or audio runs differ                              | `noise-detected`                                                                                  | `scope` (`per-call`, `per-site`, `unknown`), `runs`, `indicators`[] | info     |
| R19 | `screen-geometry`              | Available area larger than the screen, or the outer window larger by more than 32 px on a single screen                          | `screen-geometry-impossible`                                                                      | `problems`[]                                                    | medium   |
| R20 | `screen-vs-device-model`       | Screen size or pixel ratio not among the device model's (iPhone table; Android by reference)                                      | `device-geometry-impossible`                                                                      | `model`, `screen`[], `pixelRatio`                               | medium   |
| R21 | `voices-vs-os`                 | Local Apple voices (`com.apple.*`) off Apple OSes, or local `Microsoft …` voices off Windows; online voices are ignored            | `apple-voices`, `windows-voices`                                                                  | `uaOs`, `voices`[]                                              | medium   |
| R22 | `codecs-vs-os`                 | A codec the reference ties to other OSes is supported                                                                             | `codec-impossible`                                                                                | `uaOs`, `checked`[], `impossible`[]                             | low      |
| R23 | `automation-traces`            | `navigator.webdriver`, the `HeadlessChrome` UA token, automation indicators or tampered getters                                   | `automation-detected`                                                                             | `indicators`[] (`webdriver`, `headless-user-agent`, `tampered-getters`, indicator names), `token` | high     |
| R24 | `bot-behavior`                 | Untrusted events; every mouse click (≥ 2) without prior movement; ≥ 20 movement segments all perfectly straight                  | `bot-behavior`                                                                                    | `indicators`[]                                                  | medium   |
| R25 | `css-vs-js`                    | JavaScript screen size or pixel ratio outside the CSS-probed range, or a different `prefers-color-scheme`                        | `css-js-mismatch`                                                                                 | `compared`[], `mismatched`[]                                    | high     |

Targets (internal categories used by the summary): ua-spoofing (R01, R03), automation (R02, R23),
spoofing (R02, R04–R06, R09, R13–R17, R19–R22), proxy (R06, R08, R10), vm (R06, R13), vpn (R07,
R08, R11), tunnel (R07), anti-detect (R12, R18), headless (R13), privacy-protection (R18), bot
(R24), js-spoofing (R25).

## Reference data (`reference-v1`)

| Table                          | Content                                                                              | Status                   |
| ------------------------------ | ------------------------------------------------------------------------------------ | ------------------------ |
| ES built-ins (R03)             | 13 built-ins with the Chromium, Firefox and Safari release that shipped them         | filled                   |
| Core and exclusive fonts (R15) | Windows `Segoe UI`, Apple OSes `Helvetica Neue`; Apple-only and Windows-only fonts   | filled                   |
| iPhone geometry (R20)          | CSS sizes of iPhone models including Display Zoom, pixel ratios 2 and 3              | filled                   |
| Time-zone aliases (R08)        | Legacy IANA names and UTC spellings                                                  | filled                   |
| Math signatures (R17)          | SHA-256 of canonical `engine.math` results → engines                                  | empty: needs lab bundles |
| Android models (R20)           | UA-CH model → screen sizes and pixel ratios                                           | empty: needs lab data    |
| Codecs per OS (R22)            | MIME type with codecs → OS families that can support it                              | empty: needs lab data    |

Empty tables make their rules return `skipped` with `no-reference`. Filling them is a new
reference version (`reference-v2`) and rule set (`rules-v2`); `evaluate(…, reference=…)` lets
analyses try candidate tables first.

## `derived/anomalies.json`

```json
{
  "algorithms": { "rules": "rules-v1", "rulesReference": "reference-v1",
                  "rule:ua-vs-platform": "rule-ua-vs-platform-v1", "…": "…" },
  "derivedVersion": 1,
  "results": [
    { "ruleId": "ua-vs-platform", "ref": "R01", "algo": "rule-ua-vs-platform-v1",
      "status": "hit", "severity": "high", "targets": ["ua-spoofing"],
      "finding": "ua-os-vs-platform",
      "params": { "uaOs": "windows", "platformOs": ["macos"], "source": "navigator.platform" },
      "evidence": [ { "signal": "env.navigator", "ctx": "window", "path": "/raw/userAgent", "value": "…" },
                    { "signal": "env.navigator", "ctx": "window", "path": "/raw/platform", "value": "MacIntel" } ] }
  ],
  "sessionId": "s_…",
  "suite": "derive-v2",
  "summary": { "hits": ["ua-vs-platform"], "maxSeverity": "high", "targets": ["ua-spoofing"] }
}
```

Results are in plan order. The golden bundles `tests/golden/derive-v2/consistent` (no hits) and
`tests/golden/derive-v2/spoofed` (eight hits) pin this output byte for byte.
