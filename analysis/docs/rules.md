# Consistency rules (`rules-v1`)

The 25 rules of plan §5.7, run by suite `derive-v2` into `derived/anomalies.json` and available as
`nunchi_analysis.rules.evaluate(evidence)`. Each result has:

- `status`: `hit` (inputs contradict each other), `pass` (checked and consistent) or `skipped`
  (an input is missing, finding `missing-input`, or no reference data covers it, finding
  `no-reference`). A rule never passes silently on missing data.
- `finding` and `details`: a stable code and structured values, so interfaces can phrase them in
  any language (`explain(result)` gives English).
- `evidence`: every value the rule read, as `{signal, ctx, path, value}` where `path` is a JSON
  Pointer into the `SignalResult` (`/raw/platform`, `/rawRuns`) or, for `signal: "network"`, into
  the capture server's adapter outputs (`/ja4`).

Raw field names are listed in [W5-contract.md §5](../../docs/proposals/W5-contract.md). The
claimed user agent is `navigator.userAgent`, or the HTTP `User-Agent` when JavaScript did not run.
Thresholds and reference data (`reference-v1`) are part of the rule versions.

## Rules

| Rule | Id                              | Hits when (findings)                                                                                                                                                                                  | Targets                      | Severity |
| ---- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | -------- |
| R01  | `rule-ua-platform-v1`           | UA OS is incompatible with `navigator.platform` (`Win*`, `Mac*`, `iPhone/iPad/iPod`, `Linux*` = Linux, Android or ChromeOS) or with UA-CH `platform` (`os-mismatch`)                                  | ua-spoofing                  | high     |
| R02  | `rule-tls-grease-v1`            | UA claims a Chromium browser but neither cipher suites nor extensions carry a GREASE value, as curl, Go and Python stacks do (`chromium-without-grease`)                                              | automation, spoofing         | high     |
| R03  | `rule-ua-version-features-v1`   | Claimed engine major is ≥ 2 above the newest version that lacks a reported-absent built-in, or ≥ 2 below the release that shipped a reported-present one (`claims-newer/older-than-features`)          | ua-spoofing                  | medium   |
| R04  | `rule-pq-key-share-v1`          | Chromium ≥ 131 without X25519MLKEM768 (0x11EC) in `supported_groups` (`pq-missing`); the enterprise policy that disables it causes the same, hence low                                                 | spoofing                     | low      |
| R05  | `rule-h2-pseudo-header-order-v1` | HTTP/2 pseudo-header order differs from the engine's: Blink `m,a,s,p`, Gecko `m,p,a,s`, WebKit `m,s,p,a` or `m,s,a,p` (`order-mismatch`)                                                             | spoofing                     | medium   |
| R06  | `rule-tcp-ttl-os-v1`            | Initial TTL (observed rounded up to 64/128/255) is not 128 for Windows or 64 for other OSes (`ttl-mismatch`)                                                                                          | proxy, vm, spoofing          | medium   |
| R07  | `rule-small-mss-datacenter-v1`  | MSS < 1400 and the IP's ASN type is `hosting` (`tunnel-from-hosting`)                                                                                                                                 | vpn, tunnel                  | medium   |
| R08  | `rule-timezone-geoip-v1`        | `Intl` time zone differs from the IP's time zone after alias normalization (`timezone-mismatch`); neighbouring zones of one offset also differ, hence low                                              | vpn, proxy                   | low      |
| R09  | `rule-accept-language-v1`       | Primary language of `Accept-Language` (by q-value) differs from that of `navigator.languages` (`language-mismatch`)                                                                                   | spoofing                     | medium   |
| R10  | `rule-webrtc-srflx-v1`          | No WebRTC server-reflexive address of the HTTP address's IP version equals the HTTP address (`srflx-differs`)                                                                                         | proxy                        | medium   |
| R11  | `rule-dns-resolver-country-v1`  | DNS resolver country differs from the IP country (`country-mismatch`); public anycast resolvers can cause this, hence low                                                                             | vpn                          | low      |
| R12  | `rule-cross-context-v1`         | `userAgent`, `languages`, `hardwareConcurrency` or `timeZone` differ between execution contexts (records per `ctx`, or `engine.context-consistency`) (`context-mismatch`)                             | anti-detect                  | high     |
| R13  | `rule-webgl-renderer-os-v1`     | Apple GPU off Apple OSes (`apple-gpu-off-apple`), Direct3D off Windows (`direct3d-off-windows`), Metal off Apple (`metal-off-apple`), virtual GPU (`virtual-gpu`), software renderer in a non-headless UA (`software-renderer`) | spoofing, headless, vm       | high     |
| R14  | `rule-webgpu-webgl-vendor-v1`   | WebGL GPU vendor matches none of the WebGPU adapters' vendors (`vendor-mismatch`); empty adapter info (Brave) is skipped                                                                              | spoofing                     | medium   |
| R15  | `rule-fonts-os-v1`              | The claimed OS's core font was probed but not found while a font exclusive to another OS was (`foreign-fonts`)                                                                                        | spoofing                     | medium   |
| R16  | `rule-cpu-architecture-v1`      | UA-CH `architecture` differs from the architecture measured by the NaN sign byte of `engine.math` (`architecture-mismatch`)                                                                           | spoofing                     | high     |
| R17  | `rule-math-engine-v1`           | The Math result signature belongs to another engine (`engine-mismatch`)                                                                                                                               | spoofing                     | medium   |
| R18  | `rule-render-noise-v1`          | Canvas runs differ, known-answer pixels deviate, the cross-site render differs, or audio runs differ (`noise-detected`)                                                                                | privacy-protection, anti-detect | info  |
| R19  | `rule-screen-geometry-v1`       | Available area larger than the screen, or the outer window larger than the screen by more than 32 px on a single screen (`geometry-impossible`)                                                       | spoofing                     | medium   |
| R20  | `rule-device-geometry-v1`       | Screen size or pixel ratio not among the device model's (`geometry-impossible-for-model`): iPhone CSS sizes and ratios 2 or 3; Android models by reference                                            | spoofing                     | medium   |
| R21  | `rule-voices-os-v1`             | Local voices of Apple (`com.apple.*`) off Apple OSes (`apple-voices`), or local `Microsoft …` voices off Windows (`windows-voices`); online voices are ignored                                         | spoofing                     | medium   |
| R22  | `rule-codecs-os-v1`             | A codec the reference ties to other OSes is supported (`codec-impossible`)                                                                                                                            | spoofing                     | low      |
| R23  | `rule-automation-traces-v1`     | `navigator.webdriver`, any automation indicator, or tampered getters (`automation-detected`)                                                                                                         | automation                   | high     |
| R24  | `rule-bot-behavior-v1`          | Untrusted events; every mouse click (≥ 2) without prior movement; ≥ 20 movement segments all perfectly straight (`bot-behavior`)                                                                     | bot                          | medium   |
| R25  | `rule-css-vs-js-v1`             | JavaScript screen size or pixel ratio outside the CSS-probed range, or a different `prefers-color-scheme` (`css-js-mismatch`)                                                                         | js-spoofing                  | high     |

## Reference data (`reference-v1`)

| Table                     | Content                                                                                  | Status                     |
| ------------------------- | ---------------------------------------------------------------------------------------- | -------------------------- |
| ES built-ins (R03)        | 13 built-ins with the Chromium, Firefox and Safari release that shipped them             | filled                     |
| Core and exclusive fonts (R15) | Windows `Segoe UI`, macOS/iOS `Helvetica Neue`; Apple-only and Windows-only fonts    | filled                     |
| iPhone geometry (R20)     | CSS sizes of iPhone models including Display Zoom, pixel ratios 2 and 3                  | filled                     |
| Time-zone aliases (R08)   | Legacy IANA names and UTC spellings                                                      | filled                     |
| Math signatures (R17)     | SHA-256 of canonical `engine.math` results → engines                                      | empty: needs lab bundles   |
| Android models (R20)      | UA-CH model → screen sizes and pixel ratios                                               | empty: needs lab data      |
| Codecs per OS (R22)       | MIME type with codecs → OS families that can support it                                  | empty: needs lab data      |

Empty tables make their rules return `skipped` with `no-reference`. Filling them is a new
reference version (`reference-v2`) and rule set (`rules-v2`); `evaluate(…, reference=…)` lets
analyses try candidate tables first.

## `derived/anomalies.json`

```json
{
  "algorithms": { "rules": "rules-v1", "rulesReference": "reference-v1",
                  "rule:R01": "rule-ua-platform-v1", "…": "…" },
  "derivedVersion": 1,
  "results": [
    { "rule": "R01", "algo": "rule-ua-platform-v1", "status": "hit", "severity": "high",
      "targets": ["ua-spoofing"], "finding": "os-mismatch",
      "details": { "claimedOs": "windows", "platformOs": ["macos"], "source": "navigator.platform" },
      "evidence": [ { "signal": "env.navigator", "ctx": "window", "path": "/raw/userAgent", "value": "…" },
                    { "signal": "env.navigator", "ctx": "window", "path": "/raw/platform", "value": "MacIntel" } ] }
  ],
  "sessionId": "s_…",
  "suite": "derive-v2",
  "summary": { "hits": ["R01"], "maxSeverity": "high", "targets": ["ua-spoofing"] }
}
```

The golden bundles `tests/golden/derive-v2/consistent` (no hits) and `tests/golden/derive-v2/spoofed`
(eight hits) pin this output byte for byte.
