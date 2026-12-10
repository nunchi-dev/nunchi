# FingerprintJS 5.3.0 (`fingerprintjs-v1`, fidelity A)

- Target: the open-source `visitorId` of `@fingerprintjs/fingerprintjs@5.3.0` (npm, 2026-10;
  SRI `sha512-goxeuSCF/LR8E/lcsCh/YTjhlFW7AOhj4A9RQ5GHpBOKwkX/OG3z8mY5ADR1xGVRB5bSEJB66WNh5eBwehx2nQ==`).
- License: MIT, Copyright (c) 2025 FingerprintJS, Inc. v5.0 (2025-10-22) returned to MIT; v4.x is
  BSL 1.1 and was not consulted.
- Code: [`fingerprintjs.py`](../../analysis/src/nunchi_analysis/adapters/fingerprintjs.py),
  engine checks in [`fpjs_engine.py`](../../analysis/src/nunchi_analysis/adapters/fpjs_engine.py),
  filter data in [`data/fingerprintjs_5_3_0_filters.json`](../../analysis/src/nunchi_analysis/adapters/data/fingerprintjs_5_3_0_filters.json).
- Verified: bit-for-bit `visitorId` and all 42 components in Chromium 159, Firefox 159 and
  WebKit 27.2 ([golden vectors](../../analysis/tests/adapters/golden/README.md)).

## Algorithm

`visitorId = x64hash128(componentsToCanonicalString(components))`:

- components sorted by key (JavaScript default sort), each written `key:JSON.stringify(value)`,
  `key:undefined` for an undefined value or `key:error` when the source threw, joined with `|`
  (`:`, `|` and `\` in keys are backslash-escaped);
- MurmurHash3 x64 128-bit over the UTF-8 bytes, printed as two big-endian 64-bit halves.

Rebuilding the string needs JavaScript semantics in Python: `Number#toString` layout, members with
`undefined` dropped by `JSON.stringify`, `Array#sort` on string forms (`[1920, 1080]` and
`[800, 1280]` sort differently), `Number()`, `parseInt` and `parseFloat` (JavaScript whitespace
and ASCII digits only, checked against V8) and `Math.round`
([`jsvalue.py`](../../analysis/src/nunchi_analysis/adapters/jsvalue.py)).

## Components and their raw inputs

| Component                                                                                                               | Raw input                                         | Library behaviour reproduced                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `userAgentData`                                                                                                         | B2 brands, mobile, platform, 4 high-entropy hints | GREASE brands dropped, `Chromium` dropped when other brands exist, `highEntropyStatus: not_allowed`                                        |
| `fonts`                                                                                                                 | R4 `fpjs-52`                                      | font available when any of the 3 base spans differs in `offsetWidth` or `offsetHeight`                                                     |
| `domBlockers`                                                                                                           | E1 `blockedSelectors`                             | only on WebKit and Android; filter active above 60 % blocked selectors                                                                     |
| `fontPreferences`                                                                                                       | R4 `preferences.fpjs`                             | Chromium 128+: `floor(width × dpr × 1000) / 1000` (whole pixels on Android)                                                                |
| `audio`                                                                                                                 | A1 PCM (or `sumAbs`)                              | sum of `                                                                                                                                   | sample | `over 4500..4999; −4 on Safari 17+ and Samsung Internet 26+, −2 without`OfflineAudioContext`, −1 on old mobile Safari |
| `screenFrame`                                                                                                           | B4                                                | `[availTop, width−availWidth−availLeft, height−availHeight−availTop, availLeft]` rounded to 10; `undefined` on Safari 17+ and Firefox 143+ |
| `canvas`                                                                                                                | R1 `fpjs-text`, `fpjs-geometry`                   | data URLs rebuilt from the PNG bytes; `skipped` on Safari 17+ and Firefox 120+, `unstable` when the text image re-encodes differently      |
| `languages`                                                                                                             | B1                                                | `[[language], languages]`, the second omitted on Chromium 86+                                                                              |
| `screenResolution`                                                                                                      | B4                                                | `[width, height]` sorted as strings, reversed; `undefined` on Safari 17+                                                                   |
| `hardwareConcurrency`                                                                                                   | B3                                                | Firefox 143+: 8 when ≥ 8, else 4                                                                                                           |
| `timezone`, `dateTimeLocale`                                                                                            | B5                                                | IANA zone, else `UTC±<minutes>` from the January/July offsets                                                                              |
| `platform`                                                                                                              | B1, engine                                        | `MacIntel` on mobile WebKit becomes `iPad` or `iPhone`                                                                                     |
| `plugins`, `osCpu`, `cpuClass`, `vendor`, `pdfViewerEnabled`                                                            | B1                                                | `null` raw values read as `undefined`                                                                                                      |
| `touchSupport`, `vendorFlavors`                                                                                         | B3, B9 probes                                     |                                                                                                                                            |
| `sessionStorage`, `localStorage`, `indexedDB`, `openDatabase`                                                           | B7 `apis`                                         | a thrown `SecurityError` counts as present                                                                                                 |
| `cookiesEnabled`, `privateClickMeasurement`                                                                             | B10                                               |                                                                                                                                            |
| `colorGamut`, `invertedColors`, `forcedColors`, `monochrome`, `contrast`, `reducedMotion`, `reducedTransparency`, `hdr` | C1                                                | first matching query in the library's order                                                                                                |
| `math`, `architecture`                                                                                                  | J1                                                | 24 values evaluated by the browser, NaN sign byte                                                                                          |
| `applePay`                                                                                                              | B12, B10                                          | −1 no API, −3 cross-origin frame, −2 insecure-context error                                                                                |
| `audioBaseLatency`                                                                                                      | A4                                                | only on Android and WebKit, −2 elsewhere                                                                                                   |
| `webGlBasics`, `webGlExtensions`                                                                                        | R6                                                | debug renderer info skipped on Gecko, `WEBGL_polygon_mode` skipped on Chromium and WebKit, parameters sorted                               |

Engine detection (`isChromium`, `isWebKit`, `isGecko143OrNewer`...) is recomputed from the
`env.api-surface` probes, so the adapter makes the same branch decisions as the library.

## Limitations

- **Screen-frame backup.** FingerprintJS remembers the last non-zero screen frame for the page's
  lifetime and returns it when the current frame is all zeros, and it exits programmatic
  fullscreen to read the frame. The adapter sees one observation; it matches the library when
  the frame did not change between page load and the measurement and no element was fullscreen.
- **Asynchronous failures.** Audio rendering that times out or stays suspended gives −3 in the
  library; the SDK reports such a run as failed, so the adapter reports the gap instead of
  guessing −3.
- **Audio graph timing.** The library starts rendering at load and finishes on `get()`; results
  are identical as long as rendering completes (it always did in the golden runs).
- **Probe drift.** New browser releases can change engine checks. The probe list is pinned with
  the library version; a FingerprintJS upgrade means a new adapter id and new probes.
