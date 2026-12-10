# W9 contract proposal: raw shapes for service fingerprint adapters

- Status: proposed by track W9 (service fingerprint adapters), 2026-12-02. Accepted by the main
  session on 2026-12-02: §1.1-§1.4, §2 (forwarded to W1, W2 and W3, who change the registry
  entries in their implementation pull requests), §3 and §4 (both implemented in this pull
  request) and §6. §1.5 is resolved by W6's segment envelopes, without a new bundle file.
- Affects: `registry/signals.yaml` (raw fields and params of 26 signals), `docs/specs/collect-payload.md`
  (JavaScript value encoding), `scripts/codegen.mjs` (reverse index), `NOTICE`
- Tracks that implement it: W1 (env, CSS, engine collectors), W2 (render, audio, media collectors),
  W3 (HTTP headers, IP), W6 (pinned browser image for golden vectors)
- Reference implementation: [`analysis/tests/adapters/golden/collect.js`](../../analysis/tests/adapters/golden/collect.js)
  collects every field below in a real browser; the W9 golden vectors were recorded with it.

## Why

Plan §5.8 asks for exact (fidelity A) reproductions of FingerprintJS, ThumbmarkJS and ClientJS from
stored raw evidence. A library's value can only be recomputed when the raw record holds exactly
what the library reads, measured the way the library measures it. W9 implemented the adapters and
verified them bit for bit against FingerprintJS 5.3.0, ThumbmarkJS 1.13.0 and ClientJS 0.2.1 in
Chromium 159, Firefox 159 and WebKit 27.2 ([adapter docs](../adapters/README.md)). This document
lists the raw fields those adapters read, so that the SDK collectors produce them and the registry
declares them.

Field names follow the registry's camelCase convention. "Library-shaped" variants (`fpjs-*`,
`thumbmark`, `clientjs`) must follow the named library's procedure line by line; `collect.js`
names the library function each one mirrors.

## 1. Conventions

### 1.1 Absent values

The payload rule "absent properties are `null`" stays. Adapters map `null` back to JavaScript
`undefined` for properties that are `undefined` when unsupported (`navigator.pdfViewerEnabled`,
`deviceMemory`, `screen.deviceXDPI`...); `env.navigator`'s `jsvalue` fields are recorded as read
instead (§2), so there `null` is `null`. No browser returns
`null` for those properties, so the mapping is exact. Object members that a browser API omits (for
example a hint missing from `getHighEntropyValues`) are omitted from the raw object too.

### 1.2 JavaScript values JSON cannot carry (proposed addition to collect-payload.md)

Add to "Number and binary encoding":

> Small JavaScript values that JSON cannot represent are written as tagged objects:
> `{"$js": "number", "v": "NaN" | "Infinity" | "-Infinity" | "-0"}`, `{"$js": "undefined"}`,
> `{"$js": "<TypedArrayName>", "v": [numbers]}`, special elements written as the strings
> `"NaN"`, `"Infinity"`, `"-Infinity"`, `"-0"` (for example the `Float32Array` that
> `getParameter(ALIASED_LINE_WIDTH_RANGE)` returns) and `{"$js": "object", "v": "<constructor>"}`
> for host objects. A raw object never uses `$js` as a member name otherwise.

`JSON.stringify` turns `-0` into `0`, `NaN` into `null` and typed arrays into index objects, which
would make the values above unrecoverable. The Python decoder is
`nunchi_analysis.adapters.jsvalue.decode_js`.

Added by the main session on 2026-12-02 and specified in W1's payload contract pull request
(nunchi-dev/nunchi#44): a string that is not well-formed (`isWellFormed()` is false: a lone
surrogate) is written as `{"$js": "string", "v": [UTF-16 code units]}`, because ingest accepts
only I-JSON and replacing the surrogate with U+FFFD loses data. `decode_js` restores the string
with its lone surrogates (pairs joined); `encode_js` writes the tag again, so canonical JSON,
digests and the report's `components` keep the tag itself.

Made explicit after review round 2 (cross-payload-path-4): `decode_js` reads the tags above and
no other. An object with a `$js` member that is none of them (an unknown tag, or a known one
whose `v` has another shape) makes the field `malformed` for the adapters that read it. That
includes `{"$js": "error", "name": ..., "message": ...}`, which is not a raw value: it is how the
report's `components` show a source whose JavaScript code threw (FingerprintJS writes `error` for
one in its canonical string). A collector that catches an error writes it into the field section
2 defines for it (`highEntropyError`, `canMakePaymentsError`), and only an adapter turns that
field into an error. Were a raw record able to carry the tag, a client could put an error where
no library code would have one.

After review round 3 (adapters-r3-1): `<TypedArrayName>` is one of the ten typed arrays whose
elements are numbers, `Int8Array`, `Uint8Array`, `Uint8ClampedArray`, `Int16Array`, `Uint16Array`,
`Int32Array`, `Uint32Array`, `Float16Array`, `Float32Array` and `Float64Array`, the names the
`jsTagged` definition of schemas/visitor-report.schema.json lists. `decode_js` refuses any other
name, `Array` or `BigInt64Array` (whose BigInts no JSON number carries) for example, so such a field
is `malformed`: it is neither hashed as a typed array nor written back into the report under a tag
the schema refuses.

After nunchi-dev/nunchi#49 (53e6920): the member name `$digest` is reserved for the digest form
of documents, as `$js` is for tags. A raw value that holds an object with a `$digest` member, at
any depth, is `malformed` for its field like an unknown tag, so no component passes for a digest.

### 1.3 Blobs named inside the raw record

Raw records name their blobs by SHA-256, as `render.canvas2d` already does (`pngSha256`,
`rgbaSha256`). `audio.offline.compressor` and `audio.offline.variants` add `pcmSha256`.
`blobRefs` are SHA-256 content addresses too (contract PR nunchi-dev/nunchi#10); the golden
vectors follow that.

A value in such a field that is not 64 hex digits (an empty string, any other text) names no
blob, so the adapters read it as `malformed` there, not as `blob-missing` (adapters-w9-6).

### 1.4 Variant entries

Variant lists (`variants`) may repeat a variant once per run with an integer `run` (0-based), for
libraries that render the same scene several times and combine the results.

### 1.5 Skip reasons in bundles (resolved by the W6 envelope)

Adapters need the payload's `skipped` list: a browser without `OfflineAudioContext` gives
FingerprintJS `audio: -2`, which differs from "not collected". W9 first proposed a separate
`client/skipped.jsonl`; none is needed. Under W6's accepted proposal a bundle keeps every
accepted payload as a segment envelope, `client/payloads/<payloadId>.json` (the whole payload,
`skipped` included, without inline blob data). `RawEvidence.from_bundle` reads the skip reasons
there and merges segments by W5's evidence-loader rules (`evidence-merge-v1`): a signal with a
record has no skip reason, whatever a segment's `skipped` list says; otherwise the reason of the
latest segment that skipped it wins, where `plan` (left out by the collection plan) only counts
when no segment gave another reason.

## 2. Raw fields per signal

Types: `string`, `number`, `integer`, `boolean`, `T|null`, `T[]`, `object`, `jsvalue` (any JSON value
with the tagged encoding of §1.2). "Bump" marks registry entries whose `version` must increase.

The adapters read exactly these versions (`RAW_VERSIONS` in `adapters/evidence.py`): 2 for the six
bumped entries (`env.navigator`, `env.uach`, `env.screen`, `render.canvas2d`, `render.fonts`,
`audio.offline.compressor`, as W1 and W2 implement them) and for `audio.offline.variants` (W2's own
bump in nunchi-dev/nunchi#60, see its section), and 1 for the others. A component that declares only
fields that are the same in an earlier version reads that version too (`SAME_IN_EARLIER_VERSIONS`;
so far A2's `thumbmark` in version 1). A record of another version has another shape or other
values, so it is a gap, `raw-version:<v>` (report reason `unavailable`), never a guess: the SDK's
`env.navigator` 1 lists plugin names where version 2 has objects. A later bump of any of these
entries needs the adapters updated in the same change.

### env.navigator (B1) — W1

| Field                                                                    | Type                   | Meaning                                                                                                                                                                                            |
| ------------------------------------------------------------------------ | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `userAgent`, `appVersion`, `platform`, `vendor`, `product`, `productSub` | jsvalue                | `navigator.*` as returned                                                                                                                                                                          |
| `vendorSub`                                                              | jsvalue                | `navigator.vendorSub`                                                                                                                                                                              |
| `language`                                                               | jsvalue                | `navigator.language`                                                                                                                                                                               |
| `languages`                                                              | string[]\|string\|null | `navigator.languages` copied as returned (an array; legacy browsers return a string)                                                                                                               |
| `userLanguage`, `browserLanguage`, `systemLanguage`, `oscpu`, `cpuClass` | jsvalue                | legacy or engine-specific `navigator.*`                                                                                                                                                            |
| `cookieEnabled`                                                          | boolean                | `navigator.cookieEnabled`                                                                                                                                                                          |
| `pdfViewerEnabled`                                                       | boolean\|null          | `navigator.pdfViewerEnabled`                                                                                                                                                                       |
| `doNotTrack`                                                             | jsvalue                | `navigator.doNotTrack`                                                                                                                                                                             |
| `globalPrivacyControl`                                                   | boolean\|null          | `navigator.globalPrivacyControl`                                                                                                                                                                   |
| `javaEnabled`                                                            | boolean\|null          | `navigator.javaEnabled()`; `null` when the method is missing                                                                                                                                       |
| `webdriver`                                                              | boolean\|null          | `navigator.webdriver`                                                                                                                                                                              |
| `plugins`                                                                | object[]\|null         | One entry per `navigator.plugins[i]` in order (a falsy entry is `null`): `{name, filename, description, mimeTypes: [{type, suffixes, description}]}`; `null` when `navigator.plugins` is undefined |

The current example payload stores plugin names only; FingerprintJS needs descriptions and MIME
types, ThumbmarkJS the file names. Bump.

The `jsvalue` fields above are recorded losslessly (ADR 0002; main session decision of
2026-12-04, W1's nunchi-dev/nunchi#33): a string as read, an absent or `undefined` property as
`{"$js": "undefined"}`, a real `null` as `null`, and any other type through the tagged encoding
(§1.2), so a page that changes a property to a non-string keeps what it set. Adapters read the
tag as JavaScript `undefined` and `null` as `null`, field by field as each library reads the
property (adapters-r6-2): FingerprintJS's `languages` pushes the language unless it is
`undefined`, so a real `null` is pushed; its Android test runs `appVersion` through `String()`
(adapters-r4-4); ClientJS concatenates, giving `"undefined"` or `"null"`.

### env.uach (B2) — W1

| Field                | Type                        | Meaning                                                                                                                                                                     |
| -------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `brands`             | {brand, version}[]\|null    | `navigator.userAgentData.brands` in order, GREASE entries included; `null` without `userAgentData`                                                                          |
| `mobile`, `platform` | boolean\|null, string\|null | low-entropy values                                                                                                                                                          |
| `highEntropy`        | object\|null                | the object resolved by `getHighEntropyValues(["architecture", "bitness", "model", "platformVersion"])`, members as returned (`null` when the method is missing or rejected) |
| `highEntropyError`   | {name, message}\|null       | the rejection, e.g. `NotAllowedError`                                                                                                                                       |

Request exactly those four hints in one call (FingerprintJS's set). Further hints
(`fullVersionList`, `wow64`, `formFactors`) go into a separate field so the four-hint call stays
identical. Bump.

### env.hardware (B3) — W1

`hardwareConcurrency` (number\|string\|null, as returned), `deviceMemory` (number\|null),
`maxTouchPoints` (number\|null), `msMaxTouchPoints` (number\|null),
`jsHeapSizeLimit` (number\|null, `performance.memory.jsHeapSizeLimit`).

### env.screen (B4) — W1

The registry's fields stay; add `deviceXDPI` and `deviceYDPI` (number\|null, legacy
`screen.deviceXDPI`/`deviceYDPI`, read by ClientJS). Bump.

### env.intl (B5) — W1

| Field                                         | Type         | Meaning                                                               |
| --------------------------------------------- | ------------ | --------------------------------------------------------------------- |
| `intl`, `dateTimeFormat`                      | boolean      | `window.Intl` and `Intl.DateTimeFormat` exist                         |
| `timeZone`, `locale`                          | string\|null | `new Intl.DateTimeFormat().resolvedOptions().timeZone` / `.locale`    |
| `year`                                        | integer      | the current year used below                                           |
| `timezoneOffsetJanuary`, `timezoneOffsetJuly` | number       | `new Date(year, 0, 1).getTimezoneOffset()` and `new Date(year, 6, 1)` |
| `timezoneOffsetNow`                           | number       | `new Date().getTimezoneOffset()` at collection time                   |

### env.storage (B7) — W1

| Field        | Type                  | Meaning                                                                                                                                                                                                             |
| ------------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apis`       | object                | `localStorage`, `sessionStorage`, `indexedDB`, `openDatabase`: `"present"` when `!!window.<name>` is true, `"absent"` when false, otherwise the name of the error thrown by the property access (`"SecurityError"`) |
| `quota`      | number\|null          | `(await navigator.storage.estimate()).quota`                                                                                                                                                                        |
| `quotaError` | {name, message}\|null | rejection of `estimate()`                                                                                                                                                                                           |

### env.api-surface (B9) — W1

`probes`: an object from probe id to result. The probe list belongs in the registry `params`
(`params.probes`, inline in the entry), so that adding a probe bumps the entry. Ids are
self-describing:

| Id form                                           | Result                                                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------ |
| `in:window.X`, `in:navigator.X`, `in:document.X`  | `'X' in window` (navigator, document)                                    |
| `in:I.prototype.X`                                | `'X' in window.I.prototype`, or `null` when `window.I` is missing        |
| `in:I.X`                                          | `'X' in window.I`, or `null` when `window.I` is missing                  |
| `in:visualViewport.segments`                      | `'segments' in visualViewport`, or `null`                                |
| `in:document.documentElement.style.MozAppearance` | `'MozAppearance' in document.documentElement.style`, or `null`           |
| `in:newAudio.sinkId`                              | `'sinkId' in new Audio()`                                                |
| `css:A` / `css:A                                  | B`                                                                       | `CSS.supports(A)` / `CSS.supports(A, B)` (the call form matters) |
| `str:window.X`                                    | `String(window.X)`                                                       |
| `native:window.print`                             | `/^function\s.*?\{\s*\[native code]\s*}$/.test(String(window.print))`    |
| `truthy:E`                                        | `!!E`                                                                    |
| `obj:window.X`                                    | `!!(window.X && typeof window.X === 'object')`                           |
| `call:document.createEvent(TouchEvent)`           | `true` when the call does not throw                                      |
| `intl:collation:dict`                             | `Intl.supportedValuesOf('collation').includes('dict')`, `false` on error |

A probe that throws records `null`. The 95 probes W9 needs are the `WINDOW_KEYS`, `NAVIGATOR_KEYS`,
`DOCUMENT_KEYS`, `PROTOTYPE_KEYS`, `STATIC_KEYS`, `CSS_CONDITIONS` and `OBJECT_KEYS` lists of
`collect.js` plus the named probes after them; they are FingerprintJS's engine checks (`isChromium`,
`isWebKit`, `isGecko143OrNewer`...), its vendor flavors, ThumbmarkJS's `navigator.brave`, and
FingerprintJS's touch checks. They double as an API-presence vector for version estimation
(plan §5.7 rule 3).

### env.privacy-traces (B10) — W1

| Field                 | Type                 | Meaning                                                                                                              |
| --------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `cookieWriteTest`     | boolean              | FingerprintJS `areCookiesEnabled`: write `cookietest=1; SameSite=Strict;`, read it back, delete it; `false` on error |
| `attributionSourceId` | string\|number\|null | `a.attributionSourceId ?? a.attributionsourceid` of a new `<a>`                                                      |
| `framed`              | boolean              | `window.top !== window`                                                                                              |
| `crossOriginAncestor` | boolean              | an ancestor frame has another origin (or access throws `SecurityError`)                                              |
| `privateMode`         | boolean\|null        | private-browsing verdict, `null` when unknown (read by the C model; W1/W5 define the detector)                       |

### env.auth-payment (B12) — W1

`applePay`: `{constructorIsFunction, canMakePaymentsIsFunction, canMakePayments (boolean|null),
canMakePaymentsError ({name, message}|null), supportsVersionMax (integer|null), supportsVersionError}`.
Call `canMakePayments()` only when no ancestor is cross-origin (it logs a console error otherwise,
which FingerprintJS also avoids). `supportsVersionMax` is the highest `v` in 15..1 for which
`ApplePaySession.supportsVersion(v)` is true, `0` when none, evaluated only on `https:` pages.
`webauthn`: `{publicKeyCredential: boolean, uvpaa: boolean|null, clientCapabilities: object|null}`.

### css.media-queries (C1) — W1

`matches`: object from the exact query string passed to `matchMedia` to its `matches`.
`monochrome`: `null` when `(min-monochrome: 0)` does not match, otherwise the smallest `i` in 0..100
with `(max-monochrome: i)`, or `101` when none matches. The query list belongs in `params.queries`:
`color-gamut` (rec2020, p3, srgb), `prefers-contrast` (no-preference, high, more, low, less, forced),
`forced-colors` (active, none), `inverted-colors` (inverted, none), `prefers-reduced-motion` and
`prefers-reduced-transparency` (reduce, no-preference), `dynamic-range` (high, standard),
`video-dynamic-range` (standard, high), `prefers-color-scheme` (light, dark), `any-hover` and `hover`
(hover, none), `any-pointer` and `pointer` (none, coarse, fine), `update` (fast, slow), `scripting`
(none, initial-only, enabled), and `(min-monochrome: 0)`; each written `(feature: value)`.

### render.canvas2d (R1) — W2

New variant-entry fields: `run` (integer, §1.4) and `reencodeStable` (boolean, `fpjs-text` only).

- `fpjs-text`, `fpjs-geometry`: FingerprintJS `getUnstableCanvasFingerprint` on one canvas, in its
  order: 1×1 canvas, winding test (`winding` on both entries), text image 240×60 encoded twice
  (`reencodeStable` = both `toDataURL()` results equal), geometry image 122×110 on the same canvas.
- `thumbmark` (new): ThumbmarkJS `generateCanvasImageData`, three runs, `rgbaSha256` per run (no PNG).
- `clientjs` (new): ClientJS `getCanvasPrint` on a default 300×150 canvas, `pngSha256`.

Store the PNG bytes of `toDataURL()` losslessly; adapters rebuild the data URL from them. Bump.

A variant that threw keeps its `error`, no hash and, for `fpjs-text`, `reencodeStable: null`
(adapters-r4-2). FingerprintJS's canvas reads the error first: W2 records a canvas without a 2D
context as the error `2d context is not available` before the winding test (`winding` null),
which gives FingerprintJS's own value without one (`winding: false`, both images
`unsupported`). On Firefox 120+ and Safari 17+, where FingerprintJS draws no image, a recorded
`winding` is enough; anything else is `failed:<ErrorName>` on `variants[fpjs-text]`.

### render.fonts (R4) — W2

| Field                    | Type         | Meaning                                                                                                                                         |
| ------------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `probeSets.fpjs-52`      | object       | FingerprintJS `getFonts` in its iframe at 48px: `baseline` `{monospace                                                                          | sans-serif | serif: [offsetWidth, offsetHeight]}`, `fonts` `{name: [[w, h] × 3 bases]}` |
| `probeSets.thumbmark-90` | object\|null | ThumbmarkJS `getFontMetrics`: `measureText('WwMmLli0Oo').width` at 72px in an iframe canvas, `baseline` and `fonts` as numbers                  |
| `probeSets.clientjs`     | object       | ClientJS `fontdetect.js` spans in the page body at 72px, same layout as `fpjs-52`                                                               |
| `preferences.fpjs`       | object       | FingerprintJS `getFontPreferences`: raw `getBoundingClientRect().width` of the 7 presets, the frame's `devicePixelRatio` and the `zoom` applied |

Each probe set records measurements, not verdicts; the font lists (52, 90 and 245 names) go
inline in the entry's `params`, which the code generator exports to all three languages. Bump.

### render.webgl-params (R6) — W2

One WebGL 1 context (`webgl`, then `experimental-webgl`), queried in FingerprintJS's order:

| Field                                                     | Type                                                                      | Meaning                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contextType`                                             | string\|null                                                              | the context name obtained, `null` without WebGL                                                                                                                                                                                                                                                       |
| `getParameterIsFunction`                                  | boolean                                                                   |                                                                                                                                                                                                                                                                                                       |
| `debugRendererInfo`                                       | string                                                                    | `available`, `unavailable` or `skipped` (not requested on Gecko, where it logs a warning)                                                                                                                                                                                                             |
| `version`, `vendor`, `renderer`, `shadingLanguageVersion` | jsvalue                                                                   | `getParameter` results                                                                                                                                                                                                                                                                                |
| `unmaskedVendor`, `unmaskedRenderer`                      | jsvalue                                                                   | through `WEBGL_debug_renderer_info`, `null` when unavailable                                                                                                                                                                                                                                          |
| `contextAttributes`                                       | [name, jsvalue][]\|null                                                   | `getContextAttributes()` in key order                                                                                                                                                                                                                                                                 |
| `constants`                                               | [name, code][]                                                            | constant-like keys of `WebGLRenderingContext.prototype`                                                                                                                                                                                                                                               |
| `parameters`                                              | {code: jsvalue}                                                           | `getParameter(code)` for the 80 distinct codes in FingerprintJS's `validContextParameters` (`params.parameterCodes`)                                                                                                                                                                                  |
| `extensions`                                              | string[]\|null                                                            | `getSupportedExtensions()`                                                                                                                                                                                                                                                                            |
| `extensionConstants`                                      | {name: entry[]\|null\|"skipped"}                                          | per extension: `null` when `getExtension` fails, `"skipped"` for `WEBGL_polygon_mode` on Chromium and WebKit (console warning); else `[name, code]` or `[name, code, jsvalue]` with `getParameter(code)` read right after enabling the extension for the 10 codes in `params.extensionParameterCodes` |
| `shaderPrecisions`                                        | {"FRAGMENT_SHADER.LOW_FLOAT": [rangeMin, rangeMax, precision]\|null, ...} | 12 entries                                                                                                                                                                                                                                                                                            |

Without a context the record holds `contextType: null` and no other FingerprintJS member (W2's
SDK adds `error`, `webgl2` and `majorPerformanceCaveat`, all `null`); see "Browsers without a
WebGL context" below.

### render.webgl-image (R7) — W2

`contextType`: `"webgl"`, the context the images were drawn with, or `null` when the browser has
the WebGL interface but created no context (headless Firefox on Linux without GL,
`webgl.disabled`, Chromium's `--disable-3d-apis`). The signal then still succeeds and every
variant carries the error and no image; a browser without the interface is skipped as
`unsupported`. Variant `thumbmark`: ThumbmarkJS `getWebGL` scene (200×100, 137 spokes, its
shaders), `readPixels` RGBA per run (`rgbaSha256`), three runs from one context.

`contextType` was added after review sdk-render-r3-1 (W2's nunchi-dev/nunchi#29, cc9abb7); how
the adapters read it is in the next section.

### Browsers without a WebGL context (R6, R7)

Readers decide on `contextType`, never on an error text (review sdk-render-r3-1 and
adapters-w9-5, main session decisions of 2026-12-03). No context is a known state of the browser,
not a gap: each reader gives what its library or model gives without one, the same as for a
browser without the WebGL interface (`skipped: unsupported`), which every reader reads as no
context too (adapters-r4-5).

| Reader                                                                    | Signal | `contextType: null`                         | Member absent, or another value |
| ------------------------------------------------------------------------- | ------ | ------------------------------------------- | ------------------------------- |
| FingerprintJS `webGlBasics`, `webGlExtensions`                            | R6     | `-1`, the library's value without a context | `malformed`                     |
| ThumbmarkJS `hardware.videocard`                                          | R6     | `"undefined"`                               | `malformed`                     |
| ThumbmarkJS `webgl`                                                       | R7     | `{webgl: 'unsupported'}`                    | `malformed`                     |
| Fingerprint Pro, Signifyd, HUMAN and Sift models: every WebGL measurement | R6     | `undefined`                                 | `malformed`                     |
| Fingerprint Pro model `Canvas WebGL Image`                                | R7     | `undefined`                                 | `malformed`                     |
| Fingerprint Pro matching model: the six WebGL attributes                  | R6     | `undefined`                                 | `malformed`                     |

R6 knows `"webgl"` and `"experimental-webgl"` (FingerprintJS's order), R7 `"webgl"` only. Both raw
versions stayed 1 while the member's meaning was settled, so a record without it (W2's R7
collector before cc9abb7) cannot be told apart by its version: it is `malformed` (field
`contextType`) rather than a guess at whether a context existed. Under `"webgl"`, an R7 run
without an image stays a gap: W2 writes the same error text when the scene's context was
created and ThumbmarkJS's was not.

### Signals read as whole records — W1/W2

`render.webgpu` (R8), `render.domrect-svg` (R3), `render.mathml` (R5), `css.system-colors` (C2),
`media.video-codecs` (M1) and, in Sift's model, `ext.adblock` (E1).

Only the measurement-set models read these, as whole records. Shapes are the collectors' call, but
a record read whole must hold measurements only: whatever a collector keeps about the page it ran
in would enter the value. M1 and E1 also hold names (query labels, bait lists, `probeSet`); these
are fixed for a registry version, so they cannot move a value. R8 (W2, nunchi-dev/nunchi#29) keeps
`isFallbackAdapter`, `features` and `limits` per adapter request in `adapters`; the models read
the `default` request's entry, as a vendor script's `requestAdapter()` without options does
(adapters-r4-1). No adapter (`info`, `isFallbackAdapter`, `features` and `limits` all null,
`error` null) reads as `undefined`, like a missing feature. `info` alone is null also for an
adapter without a readable `GPUAdapter.info` (Chrome before 127), whose features and limits are
read (adapters-r5-1). An entry with an `error` is `failed:<ErrorName>`.

`media.eme` (M3) is T3 behind the encrypted-media consent, so Fingerprint Pro's "EME Enabled"
is omitted: a consent must not decide whether the model has a value, and no T1 signal records
whether `navigator.requestMediaKeySystemAccess` exists (adapters-r4-3). A probe of it in
`env.api-surface` would let a later model version read it.

### css.system-fonts (C3) — W1

Fingerprint Pro's and Signifyd's models read `keywords`, and of each entry `keyword`, `family`,
`size`, `weight` and `style`. The rendered `width` and `height`, `families` and what W1 keeps to
tell whether two records may be compared (`probeBox`, `framed`, `skippedFonts`;
nunchi-dev/nunchi#34) stay out: they change with the page in one and the same browser.

### audio.offline.compressor (A1) — W2

Add `pcmSha256` (§1.3). The registry params already equal FingerprintJS's graph; `sumAbs` must be
`hash += Math.abs(sample)` over samples 4500..4999 in order. Bump.

### audio.offline.variants (A2) — W2

Variant `thumbmark`: ThumbmarkJS `createAudioFingerprint` (sine 1000 Hz, compressor release 0.2,
5000 frames at 44.1 kHz): `{name, sampleRate, length, sumAbs (all samples), pcmSha256,
destinationMaxChannelCount, bufferSourceChannelCountMode}`.

Version 2 (W2, nunchi-dev/nunchi#60) replaces `panner-hrtf` with `panner-equalpower`: in
Chromium an offline render with an HRTF panner can stall for good and keep the page from
unloading. `thumbmark` is the same code in both versions, so ThumbmarkJS, which reads only that
variant, reads versions 1 and 2 (`SAME_IN_EARLIER_VERSIONS`). Signifyd's model hashes every A2
variant and reads version 2 only: a version 1 record would give it another value for the same
browser. Any other version is a gap, `raw-version:<v>`.

### audio.live.props (A4), audio.speech-voices (A6) — W2

A4 unchanged (`baseLatency`). A6: `voices` `[{voiceURI, name, lang, localService, default}]` in
`getVoices()` order, after waiting for `voiceschanged` or 800 ms when the first call is empty.
The raw is `{voices}` only: no wait timing, since A6 is `repro: emulator` and wall-clock values
would break bit-for-bit regeneration (W2, review sdk-audio-1).

### media.sdp (M5) — W2

`offers: [{name: "datachannel-av", sdp}]`: `new RTCPeerConnection({iceServers: []})`,
`createDataChannel('')`, `createOffer({offerToReceiveAudio: true, offerToReceiveVideo: true})`,
never applied. No `iceCandidatePoolSize`: a positive pool starts ICE gathering in the constructor
(host ports, mDNS announcements), a side effect a T1 collector must not have, and the offer does
not depend on it (W2, review sdk-media-3). Normalization may blank session-specific values (`o=` session id,
`ice-ufrag`, `ice-pwd`, `fingerprint`), which differ on every run, but must keep every `m=`,
`a=rtpmap`, `a=fmtp`, `a=rtcp-fb` and `a=extmap` line unchanged and in order.

### engine.math (J1) — W1

`results`: {expression id: jsvalue}; `nanSignByte`: integer, the byte at index 3 of a
`Float32Array` holding `Infinity - Infinity`. `params.expressions` lists the 32 ids and their exact
JavaScript (24 FingerprintJS `getMathFingerprint` values including its polyfills, 8 ThumbmarkJS
`getMath` values including its integrals); see `collectMath` in `collect.js`. Evaluate each
expression exactly as written: operation order changes the last bit.

### ext.adblock (E1) — W1

`probeSet: "fpjs-5.3.0-filters"` and `blockedSelectors`: the selectors of FingerprintJS's filter
list whose element has no `offsetParent`, using its `getBlockedSelectors` procedure. The selector
list is `analysis/src/nunchi_analysis/adapters/data/fingerprintjs_5_3_0_filters.json`.

### Server side — W3

- `net.http.headers` (N6): `headers` `[[name, value], ...]` in wire order, names as received.
- `net.ip.intel` (N1): `ip` (string).
- `storage.persistence-audit` (S1): `firstPartyId` (string\|null), the first-party visitor
  identifier present on the request. The server issues that cookie only to visitors who opt into
  the research contribution (`contribute=true`), for at most the retention period (30 days); by
  default (retention 1 hour) there is none and the field is `null` or absent. The matching model
  then has no value and reports `{signal: storage.persistence-audit, reason: unavailable,
  detail: not-issued, field: firstPartyId}` (main session decision, 2026-12-02). The cookie is
  `nunchi_vid` (HttpOnly); when a request carries it, W3 writes a server-context record with
  `firstPartyId` (nunchi-dev/nunchi#11). The matching model reads `firstPartyId` from that
  server record only; a value in any client context is ignored, since only the server can vouch
  for the cookie.

## 3. Reverse index (registry `usedBy`)

Plan §5.8: "the registry's 'adapters using this signal' back-reference is generated from the
adapters' `requires`". W9 generates
[`analysis/src/nunchi_analysis/adapters/requires.json`](../../analysis/src/nunchi_analysis/adapters/requires.json)
(`python -m nunchi_analysis.adapters requires --write`; a test fails when it is stale). The file
carries no registry version, so registry releases leave it unchanged.

Implemented in this pull request, which the main session allowed to change `scripts/codegen.mjs`,
`scripts/lib/registry.mjs` and `scripts/validate-registry.mjs`:

- `pnpm codegen` reads its `usedBy` map and emits `ADAPTERS_BY_SIGNAL` (Go: `AdaptersBySignal`)
  into the generated TypeScript, Go and Python constants: signal id to the sorted ids of the
  adapters that read it, in registry order, leaving out signals no adapter reads. Without the
  file the map is empty.
- `pnpm registry:validate` (and `pnpm codegen`) fail when the file names a signal id the
  registry does not have, holds a malformed or duplicate adapter id, or has a `usedBy` that is not
  the reverse of the adapters' `requires`.
- A Python test fails when the generated Python constant differs from the index, so an analysis
  pull request that changes an adapter's `requires` must run `pnpm codegen` too.

No field is written by hand in `signals.yaml`.

## 4. NOTICE

Accepted; added to the root `NOTICE` in this pull request (the one root file the main session
allowed W9 to change), with the copyright lines exactly as the upstream license files give them:

```text
This product includes ports of algorithms and data from:

FingerprintJS 5.3.0 (https://github.com/fingerprintjs/fingerprintjs), MIT License
Copyright (c) 2025 FingerprintJS, Inc

ThumbmarkJS 1.13.0 (https://github.com/thumbmarkjs/thumbmarkjs), MIT License
Copyright (c) 2024 Ilkka

ClientJS 0.2.1 (https://github.com/jackspirou/clientjs), Apache License 2.0; its LICENSE file
names no copyright holder. It bundles fontdetect.js by Lalit Patel (Apache License 2.0),
murmurhash-js 1.0.0 (https://github.com/garycourt/murmurhash-js), MIT License
Copyright (c) 2011 Gary Court
and UAParser.js 0.7.30 (https://github.com/faisalman/ua-parser-js), MIT License
Copyright (c) 2012-2021 Faisal Salman <<f@faisalman.com>>

The MIT License texts are reproduced in docs/adapters/THIRD_PARTY_LICENSES.md.
```

`docs/adapters/THIRD_PARTY_LICENSES.md` reproduces the upstream license texts verbatim. The
FingerprintJS filter list keeps its upstream base64 obfuscation.

## 5. CI

No change. The adapter tests run in the existing `python` job and need no browser: golden vectors
are checked-in fixtures. Optional later: a scheduled job in W6's pinned image that regenerates
them with `analysis/tests/adapters/golden/generate.py` and opens a pull request when a pinned
library or browser bump changes an output.

## 6. Visitor report `adapters[]` (decision for W7)

W9 decides the adapter part of W7's visitor-report proposal as follows; `adapters_report` in
`analysis/src/nunchi_analysis/adapters/report.py` produces exactly this section.

- **Ids** are algorithm ids `<name>-v<N>` (W5's rule: frozen on `main`, a changed output is a new
  `N`); the reproduced library or vendor version is in `target.version`. UI texts key on
  `<name>`. Ids: `fingerprintjs-v1`, `thumbmarkjs-v1`, `clientjs-v1` (A, `layer: client`);
  W3's ids from `derived/network.json` `algorithms` such as `ja4-v1`, `akamai-h2-v1`, `ja3-v1`,
  `ja3n-v1`, `peetprint-v1`, `p0f-v1`, `ja4t-v1`, `ja4h-abc-v1` (A, `layer: network`; JA4H's
  sections a_b_c under the key `ja4h`, since section d hashes cookie values, which the server
  does not keep);
  `fingerprint-pro-model-v1`, `signifyd-model-v1`, `akamai-bot-manager-model-v1`,
  `human-security-model-v1`, `sift-science-model-v1` (B) and `fingerprint-pro-matching-v1` (C),
  all `layer: model`. `creepjs-v1` is reserved.
- **Entry**: `{id, target: {service, version, license, source}, fidelity, layer, value, missing,
  components, notes}`. `value`, the identifier, is written whole. `missing` items are `{signal, reason, detail, field?, component?}` with
  `reason` in the report vocabulary (`not-collected` and other skips → `unavailable`,
  `skipped:consent`/`permission` → `consent`, `failed:*` and malformed records → `error`) and
  `detail` the adapter's reason, at most 200 characters, and `field` and `component` at most 256
  (longer client text, an error name, a raw version or a WebGL extension name, keeps one
  character less and ends in `…`, U+2026, as evidence-bundle.md cuts strings). Their text is
  always well-formed: a `field` can name client
  data (a blob reference, a WebGL extension name), so a lone surrogate there is written as the
  six characters of its `JSON.stringify` escape (backslash, `u`, four lowercase hex digits)
  and the document stays I-JSON; component values keep the `$js` string tag instead. Large
  component values become `{"$digest": <32 hex>, "bytes": n}`; adapter entries in
  `derived/adapters.json` follow this rule of the report, not the 4 KiB digest form of other
  derived files (evidence-bundle.md).
- **One list.** Network fingerprints join the same `adapters[]` (order: client, network, model),
  read from `derived/network.json`; W3 stays the only producer of their values.
- **Disabled JA4+.** JA4T and JA4H while JA4+ is off are left out of the list, not reported as
  `missing`: `missing` means a computable value lacks inputs, while a disabled method is a
  deployment choice. When JA4+ is on but a value is absent (no SYN capture behind a load
  balancer), the entry has `value: null` and `missing: [{signal: net.tcp.syn, reason:
  unavailable}]`.
- **Disclaimers.** B and C results carry their notes (`upper-bound model, not a real vendor
  ID`); the UI's fixed text "research-based model, not the vendor's actual ID" is compatible.
  Grade D never exists in the package.
- **Sealed document** (W3's demo API, nunchi-dev/nunchi#11). The analysis pipeline is the only
  writer of `derived/adapters.json`, uploaded with W5's documents through the admin API:
  `{adapters, algorithms, derivedVersion: 1, sessionId, suite}`, canonical JSON followed by one
  line feed (`adapters_document` and `adapters_file` in `report.py`; `python -m
  nunchi_analysis.adapters derived <bundle> --suite <name>`). `adapters` holds the client and
  model entries in report order; W3 adds the network entries from `derived/network.json` when
  it builds the report. `algorithms` maps `canonical` (`canonical-json-v1`) and each adapter's
  camelCase name to its id (`fingerprintProModel`: `fingerprint-pro-model-v1`), the key style
  of `derived/network.json`. `suite` is the suite of W5's documents in the same upload, and
  `sessionId` the bundle's. W3 adds the file to the derived-file table of `evidence-bundle.md`.
  W5's `recompute()` writes it (agreed with W5, 2026-12-02): each suite pins its list of client
  and model adapter ids and calls `adapters_document(evidence, suite=..., adapters=[get_adapter(id)
  ...])`, so W6's verify recomputes the file too and a new adapter version means a new suite.
  `RawEvidence.from_evidence` takes W5's in-memory `Evidence` (with the blob bytes passed
  separately); `nunchi_analysis.adapters` imports neither `recompute` nor the rules.

## 7. Decisions on the open questions (main session, 2026-12-02)

1. **CreepJS** is deferred to a follow-up after M1 (W1/W2 collection, then a W9 adapter); the
   scope and the SDK collection it needs are in [creepjs.md](../adapters/creepjs.md), from which
   the backlog issue is written.
2. **Golden vectors** stay in `analysis/tests/adapters/fixtures/`, next to the tests that use
   them; CONTRIBUTING's data rule will allow small test vectors from pinned environments next to
   their tests, with their generation method, while lab captures and bundles stay in
   `repro/fixtures/`.
3. **Long probe and font lists** go inline in the signal entry's `params`; moving them to a
   separate file later does not change the generated code.
4. **Skip reasons in bundles** (§1.5) come from W6's segment envelopes
   `client/payloads/<payloadId>.json`; no `client/skipped.jsonl` is written. Segments merge by
   the rules of W5's evidence loader.
