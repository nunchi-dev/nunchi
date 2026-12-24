# Consistency rules (`rules-v1`, `rules-v2`)

Rule set `rules-v2` (suite `derive-v6`) keeps every rule below unchanged and adds 25 rules and four
indicators: see [Rule set `rules-v2`](#rule-set-rules-v2).

The 25 rules of plan §5.7 and three indicators, run by suite `derive-v2` into
`derived/anomalies.json` and available as `nunchi_analysis.rules.evaluate(evidence)`. Each result
has:

- `ruleId`: the rule's stable kebab-case id, frozen once on `main` like an algorithm id and used by
  the visitor report and report statistics; `ref` is its row in plan §5.7 (`R01` to `R25`), or
  `I01` to `I03` for the indicators, which are not consistency rules but feed the verdicts; `algo`
  is the versioned implementation `rule-<ruleId>-v<N>`.
- `status`: `hit` (inputs contradict each other), `pass` (checked and consistent) or `skipped`
  (an input is missing, finding `missing-input`; no reference data covers it, `no-reference`; or
  the inputs do not single out one value, `ambiguous-input`). A rule never passes silently on
  missing data.
- `finding`: a stable kebab-case code for the specific contradiction, unique across rules and
  frozen like `ruleId`. Interfaces localize messages by `finding`.
- `params`: structured values for the message (camelCase keys; strings, numbers, booleans, null
  or arrays of them). `*Country` values are ISO 3166-1 alpha-2, `*Os` values are OS families
  (`windows macos linux android ios ipados chromeos`). `explain(result)` gives English.
  Params have no digest form, since the visitor report copies them, so a value built from a record
  is shortened as evidence-bundle.md ("Limits on bundle files") says: a string longer than 256
  characters (`PARAM_TEXT_MAX`, Unicode code points) is cut to its first 255, followed by `…`, and
  an array keeps its first 64 items (`PARAM_ITEMS_MAX`).
- `evidence`: every value the rule read, as `{signal, ctx, path, value}` where `path` is a JSON
  Pointer into the `SignalResult` (`/raw/platform`, `/rawRuns`) or, for `signal: "network"`, into
  the capture server's adapter outputs (`/ja4`). A value whose canonical form is larger than
  4 KiB is written in its digest form `{"$digest", "bytes"}`: the lowercase hex SHA-256 of
  the canonical form, and its size (`MAX_INLINE_BYTES`, see [api.md](api.md)). So is a value
  too deep for its place, which only a record deeper than the collect limits allow holds, and
  a value that holds an object with a `$digest` member at any depth, whatever its size: the
  name is reserved for the digest form (`DIGEST_MEMBER`), so a client cannot make up one.

Raw field names are listed in [W5-contract.md §5](../../docs/proposals/W5-contract.md). The
claimed user agent is `navigator.userAgent`, or the HTTP `User-Agent` when JavaScript did not run.
A signal the registry captures on the server only (`net.*`) is always read from the server's
record: `evidence-merge-v1` sets client records of such signals aside, and `RuleContext` reads
the `server` context whatever a rule asks, so a client cannot stand in for a capture.
Thresholds and reference data (`reference-v1`) are part of the rule versions.

## Rules

| Ref | `ruleId`                       | Hits when                                                                                                                            | Findings                                                                                             | `params` of a hit                                                              | Severity |
| --- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------- |
| R01 | `ua-vs-platform`               | UA OS incompatible with `navigator.platform` (`Win*`, `Mac*`, `iPhone/iPod`, `iPad`, `Linux*`) or UA-CH `platform`                   | `ua-os-vs-platform`                                                                                  | `uaOs`, `platformOs`[], `source`                                               | high     |
| R02 | `ua-vs-tls-client`             | UA claims a Chromium browser, but neither cipher suites nor extensions carry GREASE (as curl, Go and Python stacks)                  | `chromium-without-grease`                                                                            | `uaBrowser`                                                                    | high     |
| R03 | `ua-version-vs-features`       | Claimed engine major ≥ 2 above the newest version lacking a built-in missing from `present`, or ≥ 2 below one shipping a present one | `ua-newer-than-features`, `ua-older-than-features`                                                   | `engine`, `uaMajor`, `maxMajor`+`absentFeature` or `minMajor`+`presentFeature` | medium   |
| R04 | `ua-chrome-without-pq`         | Chromium ≥ 131 without X25519MLKEM768 (0x11EC); the enterprise policy that disables it causes the same, hence low                    | `pq-key-share-missing`                                                                               | `uaVersion`                                                                    | low      |
| R05 | `h2-order-vs-engine`           | HTTP/2 pseudo-header order differs from the engine's: Blink `m,a,s,p`, Gecko `m,p,a,s`, WebKit `m,s,p,a` or `m,s,a,p`                | `h2-pseudo-header-order`                                                                             | `engine`, `observed`, `expected`[]                                             | medium   |
| R06 | `tcp-ttl-os-vs-ua`             | Initial TTL (observed rounded up to 64/128/255) is not 128 for Windows or 64 for other OSes                                          | `tcp-ttl-mismatch`                                                                                   | `tcpOs` (`windows`, `unix`, `other`), `ttl`, `initialTtl`, `uaOs`              | medium   |
| R07 | `small-mss-datacenter`         | MSS < 1400 from a hosting network: W3's `hosting` flag, or `asnType` `hosting`                                                       | `tunnel-from-hosting`                                                                                | `mss`, `hosting`, `asnType` and `asOrg` (when known)                           | medium   |
| R08 | `timezone-vs-geoip`            | No country that uses the `Intl` time zone (IANA tzdata) is the IP's country; neighbouring countries share offsets, hence low         | `timezone-mismatch`                                                                                  | `timeZone`, `timeZoneCountries`[], `ipCountry`                                 | low      |
| R09 | `accept-language-vs-languages` | Primary language of `Accept-Language` (by q-value) differs from that of `navigator.languages`                                        | `language-mismatch`                                                                                  | `httpPrimary`, `jsPrimary`                                                     | medium   |
| R10 | `webrtc-ip-vs-http-ip`         | No WebRTC server-reflexive address of the HTTP address's IP version equals the HTTP address                                          | `srflx-differs`                                                                                      | `httpIp`, `srflx`[]                                                            | medium   |
| R11 | `dns-country-vs-ip`            | The DNS probe's resolver is in another country than the IP; public anycast resolvers can cause this, hence low                       | `dns-country-mismatch`                                                                               | `resolverCountry`, `ipCountry`                                                 | low      |
| R12 | `cross-context`                | A value differs between execution contexts, or a clean child frame reports other values                                              | `context-mismatch`, `clean-frame-mismatch`                                                           | `fields`[], `contexts`[] (`context-mismatch`)                                  | high     |
| R13 | `webgl-renderer-vs-ua`         | Apple GPU off Apple OSes, Direct3D off Windows, Metal off Apple, a virtual GPU, or a software renderer in a non-headless UA          | `apple-gpu-off-apple`, `direct3d-off-windows`, `metal-off-apple`, `virtual-gpu`, `software-renderer` | `renderer`, `uaOs`, `gpuVendor`, `backend`                                     | high     |
| R14 | `webgpu-vs-webgl-vendor`       | WebGL GPU vendor matches none of the WebGPU adapters' vendors; empty adapter info (Brave) is skipped                                 | `gpu-vendor-mismatch`                                                                                | `webglVendor`, `webgpuVendors`[]                                               | medium   |
| R15 | `fonts-vs-os`                  | The claimed OS's core font was probed but not detected while a font exclusive to another OS was detected                             | `foreign-fonts`                                                                                      | `uaOs`, `missing`[], `unexpected`[]                                            | medium   |
| R16 | `cpu-arch-vs-uach`             | UA-CH `architecture` differs from the architecture measured by the NaN sign byte of `engine.math`                                    | `cpu-arch-mismatch`                                                                                  | `claimed`, `measured`                                                          | high     |
| R17 | `math-vs-engine`               | The Math result signature belongs to another engine                                                                                  | `math-engine-mismatch`                                                                               | `uaEngine`, `signatureEngines`[]                                               | medium   |
| R18 | `render-noise`                 | Canvas runs differ, known-answer pixels deviate, or audio runs differ                                                                | `noise-detected`                                                                                     | `scope` (`per-call`, `per-site`, `unknown`), `runs`, `indicators`[]            | info     |
| R19 | `screen-geometry`              | Available area larger than the screen, or the outer window larger by more than 32 px on a single screen | `screen-geometry-impossible`                                                                         | `problems`[]                                                                   | medium   |
| R20 | `screen-vs-device-model`       | Screen size or pixel ratio not among the device model's (iPhone table; Android by reference)                                         | `device-geometry-impossible`                                                                         | `model`, `screen`[], `pixelRatio`                                              | medium   |
| R21 | `voices-vs-os`                 | Local Apple voices (`com.apple.*`) off Apple OSes, or local `Microsoft …` voices off Windows; online voices are ignored              | `apple-voices`, `windows-voices`                                                                     | `uaOs`, `voices`[]                                                             | medium   |
| R22 | `codecs-vs-os`                 | A codec the reference ties to other OSes is supported                                                                                | `codec-impossible`                                                                                   | `uaOs`, `checked`[], `impossible`[]                                            | low      |
| R23 | `automation-traces`            | `webdriver`, `HeadlessChrome`, automation globals or markers, or a notification permission mismatch                                  | `automation-detected`                                                                                | `indicators`[], `token`, `markers`[]                                           | high     |
| R24 | `bot-behavior`                 | Untrusted pointer, key, touch or wheel input (programmatic clicks excluded)                                                          | `bot-behavior`                                                                                       | `indicators`[], `untrustedEvents`, `untrustedTypes`[]                          | medium   |
| R25 | `css-vs-js`                    | A discrete media feature matches different values in CSS-only probes and in JavaScript                                               | `css-js-mismatch`                                                                                    | `compared`[], `mismatched`[]                                                   | high     |
| I01 | `datacenter-ip`                | Indicator: the address is on a hosting network (`hosting` true, or `asnType` `hosting`)                                              | `hosting-asn`                                                                                        | `hosting`, `asnType` and `asOrg` (when known)                                  | medium   |
| I02 | `anonymizer-ip`                | Indicator: the address is on a Tor exit, VPN or proxy list; the finding names the first of those                                     | `tor-exit`, `vpn-list`, `proxy-list`                                                                 | `lists`[] (`tor`, `vpn`, `proxy`), `asOrg` (when known)                        | info     |
| I03 | `tampered-getters`             | Indicator: JavaScript replaced native getters or methods (`engine.lie-detection`)                                                    | `getters-replaced`                                                                                   | `tampered`[]                                                                   | info     |

Targets (internal categories used by the summary): ua-spoofing (R01, R03), automation (R02, R23),
spoofing (R02, R04–R06, R09, R13–R17, R19–R22), proxy (R06, R08, R10, I02), vm (R06, R13), vpn (R07,
R08, R11, I02), tunnel (R07), anti-detect (R12, R18, I03), headless (R13),
privacy-protection (R18, I03), bot (R24, I01), js-spoofing (R25).

### Inputs

How the rules read the raw shapes of the SDK and capture-server collectors:

- **R03** reads `engine.es-features` `present`, for collector version 1 only: it probes every
  built-in of the reference table, so one missing from `present` is absent. Other versions give
  `no-reference`.
- **R12** compares per execution context `env.navigator` `userAgent` and `languages`,
  `env.hardware` `hardwareConcurrency`, `env.intl` `timeZone` and the `engine.context-consistency`
  snapshot fields `userAgent appVersion platform language languages hardwareConcurrency
  deviceMemory webdriver uaBrands uaPlatform uaMobile timeZone locale timezoneOffset` (WebGL is left
  out: OffscreenCanvas support differs between contexts). A shared worker's record (`ctx: worker`
  with a `SharedWorkerGlobalScope` `globalScope`) counts as context `sharedworker`
  (`evidence-merge-v1`). Without a context mismatch, a non-empty `engine.lie-detection`
  `cleanFrameMismatches` gives `clean-frame-mismatch` with those names as `fields`.
  Differences that stock browsers show do not count:
  - The fields that follow the user agent (`userAgent appVersion platform uaBrands uaPlatform
    uaMobile`) are compared among the page's contexts (window, iframe and dedicated worker).
    Chromium gives shared and service workers the browser's own user agent instead of the
    tab's, so theirs may differ where a stock mobile browser gives a tab another one:
    Android's desktop site, a WebView with a user agent of its own, and WebKit's desktop site
    on an iPad or iPhone, whose workers also keep the device's `platform` while the page
    says `MacIntel`. Anywhere else such a difference is the trace of an override that does
    not reach those workers, and counts.
  - A difference in `hardwareConcurrency` and `deviceMemory` alone, or a clean frame that
    differs only in those and `screen.colorDepth`: privacy browsers rewrite them in the page
    with JavaScript, as DuckDuckGo's for Android and iOS do by default.
- **R03 and R05** take the engine from the claimed user agent. An iOS browser asked for the
  desktop site sends a Macintosh string with its iOS-only product token (`CriOS/`, `EdgiOS/`,
  `FxiOS/`, `OPiOS/`): it is WebKit, so R05 expects the WebKit orders, and its `Version/`
  token is frozen, so R03 has no browser version and is skipped.
- **R05** reads the pseudo-header order from `net.http2.frames` (`pseudoHeaderOrder`, or W3's
  `headers.pseudoHeaderOrder`), else from `akamaiH2`. A name shorter than two characters (`:`)
  has no letter, as in W3's Akamai fingerprint; an order with no letter at all counts as absent,
  in the record and in `akamaiH2` alike, and R05 is then skipped (`missing-input`).
- **R07 and I01** count the address as hosting when W3's `hosting` flag (address lists) is true
  or `asnType` (ASN lists) is `hosting`; `hosting` false evaluates them. Both `null` evaluate as
  not hosting when the ASN is known and `sources` names an ASN-type list of type `hosting` (the
  ASN was checked and is on none); otherwise no list says, and they are skipped.
- **R10** reads the client's ICE candidates (`media.ice` in context `window`).
- **R11** reads W4's DNS probe records, `net.dns.resolver` `observations`, and the IP data of the
  resolver networks, `resolverNetworks` (approved for N8, docs/proposals/W5-contract.md §5;
  until the records carry it R11 is skipped with `missing-input`). The probe name travels in
  plaintext, so the visitor's resolver and anyone who sees the query on its way can ask for it
  again, with any EDNS Client Subnet, until the page nonce closes: the records are not
  authenticated. R11 compares a country only when (`nunchi_analysis.rules.resolver`):
  - no record is `refused`. The first query of a nonce that W4's store does not record leaves
    one: over the nonce's or the session's budget, from a ninth resolver network, or because
    the store failed. Whoever sees the name before the visitor's resolver asks can fill the
    budget or the networks from one operator, spoofing any ASN, so the query left out may be
    the visitor's own and every recorded one an observer's: else `refused`;
  - `network/dropped.json` counts no dropped `dns` observation of the session. Past the
    session's budgets the store keeps no later observation, not even a `refused` record, so
    the queries recorded may not be all of them: else `dropped`;
  - the records of each probe name (the query name or the fetch's host, lower-cased, without a
    trailing dot or port; one per page) are numbered 1 to n by `seq` without a gap or a
    repeat. The evidence store numbers the queries and fetches of a page nonce for every
    instance together, so a gap is a record the probe does not hold, such as a query for the
    name with more labels in front, which shares the nonce's numbers: `incomplete`;
  - each probe's record numbered 1 is a query, which came before the fetch (the browser
    fetches only once its resolver has answered; anyone else asks only after seeing the name):
    else `no-first-query`. The earliest such query in record order is the resolver address R11
    cites;
  - every query comes from one operator: a query's network is the /24 of an IPv4 source or the
    /48 of an IPv6 one, as W4's cap counts them, and networks that `resolverNetworks` gives the
    same ASN are one operator, since public resolvers ask from several egress networks. A
    network without a known ASN counts on its own. Else `several-resolvers`;
  - `resolverNetworks` gives every network the same country.

  The first five give `ambiguous-input`, the last `missing-input`. No rule reads the EDNS Client
  Subnet, not even as evidence. Not even the first query's value is surely the visitor's: an
  on-path observer can spoof a source address in the resolver's own network and win `seq` 1
  with any subnet. Such a query cannot change the network, its ASN or its country, so R11
  decides from those alone, and queries from several operators still give no verdict.
- **R08** looks the browser's `timeZone` up in the tzdata table (legacy link names such as
  `Asia/Calcutta` included) and checks that the IP's `country` is among the countries using it.
  Openly licensed geolocation data carries no IANA time zone, so the IP's own zone is not used;
  zones without a country (`Etc/UTC`) give `no-reference`.
- **R13 and R14** take the WebGL GPU from the WebGL 1 context of `render.webgl-params`
  (FingerprintJS's shape): `unmaskedVendor`/`unmaskedRenderer`, or `vendor`/`renderer` where Gecko
  reports the unmasked values. R14 reads `render.webgpu` `adapters[].info` (`vendor`,
  `architecture`, `description`).
- **R15** detects fonts by `fonts-detected-v1` over the `render.fonts` probe sets (`probeSets`): a
  family is installed when a measurement differs from its base family's (offset sets) or matches
  no base width (ThumbmarkJS set); the core font must be among the families measured.
- **R16 and R20** read the UA-CH hints `highEntropy.architecture` and `highEntropy.model`
  (`env.uach` version 2), or the top-level fields of version 1. On an ARM Linux
  (`navigator.platform` `Linux arm*` or `Linux aarch64`) R16 passes a claimed `x86` as
  `android-desktop-site`: Chrome for Android's desktop site, which large tablets use by
  default, claims x86 whatever the CPU.
- **R01** passes Linux and Android in the user agent and UA-CH `platform`, in either order, on
  such an ARM Linux: an Android browser's desktop site claims Linux, and a WebView an app gave
  a user agent of its own still sends Android as its UA-CH platform. **Unverified:** the
  WebView case has not been checked on a device.
- **R22** counts `canPlayType` `probably` or `maybe` and `mediaSource` true, in `media.video-codecs`
  and `audio.codecs`.
- **R23** reports these `indicators`: `webdriver` (true in `env.navigator`, `ext.automation` or a
  context snapshot), `webdriver-redefined` (`webdriverDefinition` `own`, or a
  `Navigator.prototype.webdriver` that JavaScript replaced, as **I03** tells), `headless-user-agent`
  (`HeadlessChrome` in the claimed user agent, in any context's `userAgent` or `appVersion`, or
  `headlessToken`; with `token`), `automation-globals` (`globalMarkers`, up to ten as `markers`),
  `automation-document-markers` (`documentMarkers`) and `notification-permission-mismatch`
  (`notificationPermission` `denied` while `notificationQueryState` is `prompt`). The Node.js
  globals `Buffer`, `emit` and `spawn`, which a page's own polyfills define, are no markers.
- **I03** lists the `engine.lie-detection` members that are not native, are shadowed on the
  instance or have extension stack names, and `Function.prototype.toString` when
  `toStringNative` is false, up to ten as `tampered`. Wrapping getters is what privacy browsers
  and extensions do, so it feeds the privacy verdict as information and is no automation trace,
  except that of `navigator.webdriver`, which only automation has a reason to replace (R23).
- **R18** gives scope `per-call` when canvas or audio runs differ, `per-site` when the canvas runs
  agree but the known-answer pattern deviates (noise seeded per site or session: Firefox FPP,
  Brave farbling) and `unknown` after a single run. The collector dropped its cross-site frame
  (`crossSiteDiffers`): the frame shares the top-level site such noise is keyed on.
- **R20** takes an iPhone's screen that the table lacks for impossible only when the user agent
  reports an iOS version the table covers (`iphone_ios`, 26 in `reference-v1`): a newer one may
  run on a newer iPhone, so it gives `no-reference`. WebKit writes 18.6 or 18.7 as the system
  version since iOS 26, so the version is Safari's `Version/` token there, and unknown without it.
- **R19** compares the outer window with the screen side for side on iPhones and iPads (an iOS
  or iPadOS user agent, or a Mac user agent with `maxTouchPoints` above 1, as iPadOS Safari
  sends for desktop sites): the long side with the long side (`outerLong>screenLong`), the
  short with the short (`outerShort>screenShort`). Their screen stays in its natural portrait
  orientation while the window follows the rotation, and `screen.orientation` exists only
  since iOS 16.4. Other devices report the screen in its current orientation, so their window
  is compared width with width and height with height; the orientation fields are not read
  (an angle is measured from the natural orientation, which is landscape on most tablets and
  monitors).
- **R24** sums `untrusted` over the `behavior.page-activity` `eventCounts` of pointer, key, touch
  and wheel events (`untrustedEvents`, `untrustedTypes`); above 0 gives the indicator
  `untrusted-events`. `click`, `dblclick` and `focus` do not count: `element.click()`, which
  pages call for downloads, file pickers and carousels, dispatches an untrusted click. The pointer
  rows of `behavior.pointer-dynamics` mix click rows in, so R24 does not read them.
- **R25** reads W4's decoded CSS probe loads, `cssBits` in `derived/network.json`
  (`css-probe-bits-v1` or `-v2`, which differ only in the container measurements that R25 does
  not read), which the capture server writes when it serves CSS probes: `values`
  maps probe ids to their condition. The media probes of catalog
  `nunchi-css` version 1 and the `(feature: value)` queries of `css.media-queries` are pinned
  tables, so no client-supplied string is parsed. For each feature that holds a true value on
  both sides, it hits when the CSS and JavaScript values share none. `preload` true or another
  catalog skip it. `controlsLoaded` does not: it is false when any control did not load, such
  as the srcdoc frame of the scrollbar measurement (`control.frame`), and the decoder already
  leaves out every probe whose own control did not load. The media probes need
  `control.background` alone; without it they are absent, and R25 skips for want of a feature
  to compare. A session can hold several pages, and the device may change state between them,
  as when it turns to dark mode. So R25 compares only when the page that ran the media queries
  has CSS loads of its own: the nonce of the payload with the latest `css.media-queries` record
  requested `control.background` (`network/css-probes.jsonl`, `missing-input` otherwise). A page
  that outlives its nonce's probe window has none, since ingest refuses them uncounted. A
  `css-probes` count in `network/dropped.json` skips R25 too (`ambiguous-input`).

## Reference data (`reference-v1`)

| Table                          | Content                                                                            | Status                   |
| ------------------------------ | ---------------------------------------------------------------------------------- | ------------------------ |
| ES built-ins (R03)             | 13 built-ins with the Chromium, Firefox and Safari release that shipped them       | filled                   |
| Core and exclusive fonts (R15) | Windows `Segoe UI`, Apple OSes `Helvetica Neue`; Apple-only and Windows-only fonts | filled                   |
| iPhone geometry (R20)          | Standard and Display Zoom sizes per iPhone family (`IPHONE_SIZES`), ratios 2 and 3 | filled, to iOS 26        |
| Time-zone aliases (R08)        | Legacy IANA names and UTC spellings                                                | filled                   |
| Time-zone countries (R08)      | IANA tzdata 2025c `zone.tab`, `zone1970.tab` and links: zone → countries using it  | filled                   |
| Math signatures (R17)          | SHA-256 of canonical `engine.math` results → engines                               | empty: needs lab bundles |
| Android models (R20)           | UA-CH model → screen sizes and pixel ratios                                        | empty: needs lab data    |
| Codecs per OS (R22)            | MIME type with codecs → OS families that can support it                            | empty: needs lab data    |

Empty tables make their rules return `skipped` with `no-reference`. Filling them is a new
reference version (`reference-v2`) and rule set (`rules-v2`); `evaluate(…, reference=…)` lets
analyses try candidate tables first.

## Verdicts (`verdicts-v1`)

`nunchi_analysis.rules.verdicts(results, evidence)` turns the results into the visitor report's
`verdicts` object (`{bot, spoofing, privacy}`, `$defs/verdicts` of the visitor-report schema),
written to `derived/anomalies.json` under `verdicts`. Each verdict has `outcome`, `confidence`
(`null` in version 1: calibration needs measured false-positive rates), `labels` and `evidence`.

- **Assignment.** bot: `ua-vs-tls-client`, `automation-traces`, `bot-behavior`, `datacenter-ip`,
  and the `software-renderer` and `virtual-gpu` findings of `webgl-renderer-vs-ua`. privacy:
  `small-mss-datacenter`, `timezone-vs-geoip`, `webrtc-ip-vs-http-ip`, `dns-country-vs-ip`,
  `render-noise`, `anonymizer-ip`, `tampered-getters`. spoofing: every other rule.
- **Outcome.** bot and spoofing: `detected` with a high hit or two medium hits, `suspected` with one
  medium hit or two low hits, `not-detected` when a rule of the verdict was evaluated, otherwise
  `unknown`. privacy: `detected` with any hit, then `not-detected` or `unknown` the same way.
- **Evidence items** are the hits as `{ruleId, finding, severity, signals, params, summary}`, ordered
  by severity (high first), then `ruleId`. `signals` are the registry ids the rule cited; network
  adapter outputs count as the signal they are computed from (`ja3`, `ja3n`, `ja4`, `peetprint`:
  `net.tls.clienthello`; `akamaiH2`: `net.http2.frames`; `ja4t`, `p0f`: `net.tcp.syn`; `ja4h`:
  `net.http.headers`). `summary` is a fixed English sentence per finding; interfaces localize by
  `finding`.
- **Labels**, in this order, on the verdict named in brackets: `webdriver` and `headless-chrome`
  (bot) from the `automation-traces` indicators `webdriver` and `headless-user-agent`;
  `datacenter` (bot) from `datacenter-ip`; `vpn`, `proxy`, `tor` (privacy) from the `lists` of
  `anonymizer-ip`, `vpn` also from `small-mss-datacenter` and `proxy` from `webrtc-ip-vs-http-ip`;
  `brave-farbling` (privacy) from `render-noise` while `env.privacy-traces` reports Brave (`brave`
  or `isBrave`); `firefox-fpp` (privacy) from `render-noise` with scope `per-site` on Gecko;
  `safari-afp` (privacy) from `render-noise` on WebKit; `antidetect-browser` (spoofing) from two
  high spoofing hits among `cross-context`, `css-vs-js`, `cpu-arch-vs-uach` and
  `webgl-renderer-vs-ua`.

## Rule set `rules-v2`

Suite `derive-v6` runs `rules-v2`: the 28 rules and indicators of `rules-v1`, with the same ids,
algorithms and results, followed by R26 to R50 and the indicators I04 to I07, in that order
(results list R01–R50, then I01–I07). Every new rule is `rule-<ruleId>-v1`. The data they read is
`reference-v2`, and their results feed `verdicts-v2`. A rule that does not apply to the claimed
browser passes with finding `not-applicable`.

| Ref | `ruleId`                      | Hits when                                                                                                                          | Findings                                                 | `params` of a hit                                  | Severity |
| --- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------- | -------- |
| R26 | `ua-vs-uach-brands`           | `navigator.userAgentData` brands under a non-Chromium user agent, or a Chromium brand major other than the user agent's            | `uach-on-non-chromium`, `uach-version-mismatch`          | `engine`, or `uaMajor`, `brandMajor`               | high     |
| R27 | `uach-mobile-vs-ua`           | UA-CH `mobile` differs from the user agent's ` Mobile` token                                                                        | `uach-mobile-mismatch`                                   | `uaMobile`, `uachMobile`                           | medium   |
| R28 | `sec-ch-ua-vs-js`             | The `Sec-CH-UA` header's brands and versions differ from the JavaScript brands                                                     | `sec-ch-ua-mismatch`                                     | `headerOnly`[], `jsOnly`[]                         | high     |
| R29 | `http-ua-vs-js-ua`            | The `User-Agent` header differs from `navigator.userAgent`                                                                         | `http-ua-differs`                                        | none                                               | high     |
| R30 | `vendor-vs-engine`            | `navigator.vendor` is not the engine's (`""` Gecko, `Google Inc.` Blink, `Apple Computer, Inc.` WebKit)                           | `vendor-mismatch`                                        | `engine`, `expected`, `observed`                   | high     |
| R31 | `product-sub-vs-engine`       | `navigator.productSub` is not the engine's (`20100101` Gecko, `20030107` otherwise)                                                | `product-sub-mismatch`                                   | `engine`, `expected`, `observed`                   | high     |
| R32 | `oscpu-vs-engine`             | `navigator.oscpu` outside Gecko, or naming another OS family than the user agent                                                   | `oscpu-outside-gecko`, `oscpu-os-mismatch`               | `engine`, or `oscpuOs`, `uaOs`                     | high     |
| R33 | `chromium-apis-vs-engine`     | `navigator.deviceMemory` or `performance.memory` (`jsHeapSizeLimit`) outside Chromium                                              | `chromium-only-api`                                      | `engine`, `apis`[]                                 | high     |
| R34 | `touch-vs-mobile-ua`          | A phone user agent (Android or iPhone) with `maxTouchPoints` 0                                                                     | `mobile-without-touch`                                   | `uaOs`, `maxTouchPoints`                           | medium   |
| R35 | `pointer-vs-mobile-ua`        | A phone user agent whose `(pointer: fine)` matches and `(pointer: coarse)` does not                                                | `mobile-with-fine-pointer`                               | `uaOs`                                             | low      |
| R36 | `dpr-vs-css-resolution`       | `devicePixelRatio` and the largest matching `min-resolution` differ by more than 0.05 dppx                                         | `dpr-resolution-mismatch`                                | `devicePixelRatio`, `resolutionDppx`               | medium   |
| R37 | `color-depth-vs-css`          | `screen.colorDepth` is neither three times the largest matching `min-color` nor 32 with 8 bits                                     | `color-depth-mismatch`                                   | `colorDepth`, `colorBits`                          | low      |
| R38 | `headless-uach-brand`         | A UA-CH brand (low or high entropy) is `HeadlessChrome` while the user agent does not say so                                       | `headless-brand`                                         | `brands`[]                                         | medium   |
| R39 | `h2-window-vs-engine`         | The HTTP/2 connection window increment (`akamaiH2` field 2, or the stream 0 `WINDOW_UPDATE`) is not the engine's in `reference-v2` | `h2-window-mismatch`                                     | `engine`, `expected`, `observed`                   | medium   |
| R40 | `tls-grease-vs-engine`        | A Gecko user agent whose ClientHello carries GREASE values (Firefox sends none)                                                    | `gecko-with-grease`                                      | `engine`                                           | medium   |
| R41 | `sec-fetch-missing`           | A complete navigation request without `Sec-Fetch-*` headers from Chromium ≥ 80, Firefox ≥ 90 or Safari ≥ 16.4, over TLS           | `sec-fetch-missing`                                      | `engine`                                           | medium   |
| R42 | `client-hints-missing`        | A complete navigation request without `Sec-CH-UA` from Chromium ≥ 90, over TLS (Android WebView left out)                          | `client-hints-missing`                                   | `uaMajor`                                          | medium   |
| R43 | `pdf-viewer-vs-plugins`       | `pdfViewerEnabled` true with no plugins, or false with plugins (iOS, iPadOS and Brave's made-up plugins left out)                  | `pdf-plugins-mismatch`                                   | `pdfViewerEnabled`, `plugins`                      | medium   |
| R44 | `chrome-object-missing`       | Desktop Chrome (not a WebView or Electron, see below) whose `ext.automation` record finds no `window.chrome`                       | `chrome-object-missing`                                  | none                                               | medium   |
| R45 | `touch-points-vs-any-pointer` | `maxTouchPoints` above 0 and `(any-pointer: coarse)` disagree (Gecko is left out: it reports touch points without a touch screen)  | `touch-pointer-mismatch`                                 | `maxTouchPoints`, `anyPointerCoarse`               | low      |
| R46 | `orientation-vs-screen`       | `screen.orientation.type` contradicts the screen's width and height (iOS, iPadOS and Gecko left out)                               | `orientation-mismatch`                                   | `orientationType`, `width`, `height`               | low      |
| R47 | `uach-model-vs-platform`      | A non-empty UA-CH `model` on another platform than Android                                                                          | `model-outside-android`                                  | `platform`, `model`                                | low      |
| R48 | `frozen-ua-tokens`            | Chrome ≥ 120 on desktop or Android (not WebView or Electron) whose user agent lacks the reduced tokens (`.0.0.0`, frozen platform)  | `unreduced-user-agent`                                   | `uaMajor`, `uaOs`, `tokens`[]                      | medium   |
| R49 | `tcp-timestamps-vs-os`        | TCP timestamps (option 8) in a Windows SYN, or none in a macOS, iOS, Linux or Android SYN                                         | `tcp-timestamps-on-windows`, `tcp-timestamps-missing`    | `uaOs`, `timestamps`                               | low      |
| R50 | `uach-brand-versions`         | No GREASE brand (`Not.A.Brand`) among the brands, or a full version whose major differs from its brand's                           | `no-grease-brand`, `full-version-mismatch`               | `brands`[]                                         | medium   |
| I04 | `standardized-values`         | Indicator, Gecko only: the `Mozilla` WebGL renderer and two more values that resistFingerprinting standardizes (see below)          | `rfp-standard-values`                                    | `indicators`[]                                     | info     |
| I05 | `software-hints`              | Indicator: fonts that only Microsoft Office, Adobe applications or Hancom Office install                                           | `software-detected`                                      | `hints`[], `fonts`[] (at most 20)                  | info     |
| I06 | `vm-rdp-emulator`             | Indicator: the WebGL renderer of a virtual machine, a remote desktop or an Android emulator                                       | `virtual-machine`, `remote-desktop`, `emulator`          | `renderer`, `gpuVendor`, `kinds`[]                 | info     |
| I07 | `antidetect-signals`          | Indicator: contradictions in two or more of the layers that anti-detect browsers rewrite, one of them high and deep (see below)    | `layer-contradictions`                                   | `layers`[], `rules`[]                              | info     |

Targets of the new rules: ua-spoofing (R26–R35, R47, R48, R50), emulation (R34, R35, R45),
js-spoofing (R36, R37, R45, R46), headless (R38, R43, R44), automation (R38, R40–R44), http-client
(R41, R42), spoofing (R39, R40, R49), proxy and vm (R49), privacy-protection (I04), software (I05),
vm, remote-desktop and emulator (I06), anti-detect (I07).

R41 and R42 read the request only when `net.http.headers` says it is `complete` and the connection
has a TLS ClientHello: a plain HTTP request or one cut short proves nothing. They replace a rule on
`navigator.language` against `languages`, which a browser's UI language can legitimately break.
R39, R40 and R49 read the network: a TLS-intercepting proxy, antivirus HTTPS scanning or some VPNs
replace the browser's TLS, HTTP/2 or TCP handshake with their own, and then these rules hit for a
real browser. They are medium or low for this reason.

A **Chromium embedder** is an Android WebView (`; wv)` in the user agent) or an Electron app
(`Electron/`). Embedders keep the full version in their user agent and may leave `window.chrome`
out, so R44 and R48 pass them as `not-applicable` with `embedder` true. UA-CH brands that name
`Chromium` alone do not make an embedder: Linux distributions' Chromium and the Chromium that
Playwright and Puppeteer drive name no product either. An embedder whose user agent names neither
token, such as some CEF apps, can therefore hit R44 or R48.
R42 leaves Android WebView out (`webview` true): it sends client hints only from version 117, and
in-app browsers that replace the whole user agent send none.

**I04 `standardized-values`** checks five indicators of Firefox resistFingerprinting:
`webgl-renderer-mozilla` (the WebGL renderer is `Mozilla`, which Firefox reports only under RFP or
`webgl.enable-renderer-query` false), `screen-is-viewport` (screen size, available size and inner
window size are one size), `utc-timezone` (`UTC`, `Etc/UTC`, `Etc/GMT`, `GMT` or
`Atlantic/Reykjavik`), `standard-core-count` (`hardwareConcurrency` is RFP's value for the
Firefox version and OS in `reference-v2`) and `no-speech-voices`. It skips without a renderer or
with fewer than three checked, and hits with the `Mozilla` renderer and two more found: a
full-screen Firefox in a UTC container with no voices shows the other four without RFP.

**I05 `software-hints`** reads only fonts (`reference-v2`): Hancom Office's own families, and not
the HY fonts that Korean Microsoft Office installs too. Windows 11 is no longer a hint.

**I06 `vm-rdp-emulator`** names `virtual-machine` (VMware, VirtualBox, Parallels, virgl, virtio,
QEMU, Hyper-V, Red Hat), `remote-desktop` (Microsoft Remote Display Adapter, RemoteFX, Citrix,
indirect display drivers) and `emulator` (Android Emulator, goldfish, ranchu). The finding is the
first of the three found, and `kinds` lists them all. A software renderer alone names none of them:
Chrome renders in software on real phones whose GPU it blocks.

**I07 `antidetect-signals`** re-runs the checks of these rules, grouped by layer: contexts
(`cross-context`), css (`css-vs-js`), hardware (`cpu-arch-vs-uach`), gpu (`webgl-renderer-vs-ua`
findings `apple-gpu-off-apple`, `direct3d-off-windows`, `metal-off-apple`, and
`webgpu-vs-webgl-vendor`) and fonts (`fonts-vs-os`). It hits with hits in two layers, one of them
contexts, css or hardware, and one of them high severity. A hit of `sec-ch-ua-vs-js`,
`http-ua-vs-js-ua`, `ua-vs-uach-brands`, `vendor-vs-engine`, `product-sub-vs-engine`,
`oscpu-vs-engine` or `chromium-apis-vs-engine` means a plain user-agent override, which an
anti-detect browser does not leave: the indicator passes as `user-agent-override`. DevTools device
emulation changes the user agent, the workers, CSS and hardware hints together and keeps the
desktop's GPU and fonts, so it passes too. It skips when no rule of any layer was evaluated.

I05 to I07 read values that other signals already collect (fonts, WebGL and the rules above), so
the registry signals `ext.software-hints`, `ext.vm-rdp-emulator` and `ext.antidetect` need no
collector of their own.

### Reference data (`reference-v2`)

`reference-v1` with three more tables:

| Table                         | Content                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| HTTP/2 window increment (R39) | Blink 15663105, Gecko 12517377; other engines `no-reference`                                 |
| RFP core counts (I04)         | Firefox ≥ 143: 8 on macOS, 4 elsewhere; earlier: 2 (Mozilla bug 1984333)                     |
| Software fonts (I05)          | Fonts that only Microsoft Office, Adobe applications or Hancom Office install                |

### Verdicts (`verdicts-v2`)

As `verdicts-v1`, with the new rules assigned: bot: `headless-uach-brand`, `tls-grease-vs-engine`,
`sec-fetch-missing`, `client-hints-missing`, `pdf-viewer-vs-plugins`, `chrome-object-missing` and
`vm-rdp-emulator` (its `virtual-machine` finding); privacy: `standardized-values`; spoofing: every
other new rule, `antidetect-signals` included. `software-hints` describes the device and feeds no
verdict. `confidence` stays `null`.

Labels, in this order: `webdriver`, `headless-chrome`, `datacenter`, `virtual-machine` (bot),
`vpn`, `proxy`, `tor`, `brave-farbling`, `firefox-fpp`, `firefox-rfp`, `safari-afp` (privacy),
`antidetect-browser` (spoofing). New sources: `headless-chrome` also from `headless-uach-brand`;
`virtual-machine` from `vm-rdp-emulator` when its finding is `virtual-machine`; `firefox-rfp` from
`standardized-values`, which then replaces `firefox-fpp`; `antidetect-browser` also from
`antidetect-signals`. A remote desktop or an emulator (`vm-rdp-emulator` findings `remote-desktop`
and `emulator`) describes the visitor and feeds no verdict, as `software-hints` does.

## `derived/anomalies.json`

```json
{
  "algorithms": { "evidenceMerge": "evidence-merge-v2", "rules": "rules-v1",
                  "rulesReference": "reference-v1", "verdicts": "verdicts-v1",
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
  "summary": { "hits": ["ua-vs-platform"], "maxSeverity": "high", "targets": ["ua-spoofing"] },
  "verdicts": {
    "bot": { "outcome": "not-detected", "confidence": null, "labels": [], "evidence": [] },
    "spoofing": { "outcome": "detected", "confidence": null, "labels": [],
                  "evidence": [ { "ruleId": "ua-vs-platform", "finding": "ua-os-vs-platform",
                                  "severity": "high", "signals": ["env.navigator"],
                                  "params": { "uaOs": "windows", "platformOs": ["macos"], "source": "navigator.platform" },
                                  "summary": "The operating system in the user agent differs from the platform." } ] },
    "privacy": { "outcome": "not-detected", "confidence": null, "labels": [], "evidence": [] }
  }
}
```

Results are in plan order, the indicators last. The golden bundles
`tests/golden/derive-v2/consistent` (no hits, every verdict `not-detected`) and
`tests/golden/derive-v2/spoofed` (nine hits; bot, spoofing and privacy `detected`) pin this output
byte for byte.
