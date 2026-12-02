# Derivations in suite `derive-v1`

Every value below is a pure function of the raw records of one session. Ids are frozen once on
`main` ([versioning rules](api.md#versioning-rules)); the golden bundle
`tests/golden/derive-v1/chrome-windows` pins the whole suite byte for byte. Suite `derive-v2` runs
the same derivations plus the consistency rules ([rules.md](rules.md)).

## Canonical JSON (`canonical-json-v1`)

RFC 8785 (JSON Canonicalization Scheme): the `envDigest` form of
[dedup.md](../../docs/specs/dedup.md) and the form of every JSON file in a bundle. Keys sorted by
UTF-16 code units, no whitespace, numbers as IEEE-754 doubles in ECMAScript formatting (integers a
double cannot hold exactly are rejected), `JSON.stringify` string escaping. All digests are
`SHA-256(algo id ‖ 0x00 ‖ canonical bytes)` truncated to 128 bits (32 hex characters). SHA-256 is
used instead of the MurmurHash3/xxHash64 the plan suggests because it is in every standard library
(Python, Go, WebCrypto), so any component can recompute a digest without extra dependencies.

## JavaScript values JSON cannot hold

Collectors send `NaN`, the infinities, `-0`, `undefined`, typed arrays and host objects inside
`raw` as tagged objects (`{"$js": "number", "v": "NaN"}`, `{"$js": "undefined"}`,
`{"$js": "Float32Array", "v": [...]}`, `{"$js": "object", "v": "WebGLBuffer"}`). Every derivation
in this suite treats them as follows:

- **Hashed as tagged.** A tagged object is an ordinary JSON object for canonical JSON (keys sort
  as usual, `$js` before `v`), so it enters the L1 hash and the layers exactly as received. `NaN`,
  `null`, `0` and `-0` therefore hash differently, which keeps raw evidence lossless.
- **Opaque to normalizers.** Number and string handling (refresh-rate snapping, rounded `sumAbs`,
  GREASE, set sorting) applies to plain JSON numbers and strings only; a tagged value passes
  through unchanged.
- **Not a number for layers, rules or matching.** Wherever a plain number or string is expected,
  a tagged value counts as absent: the layer component is `null`, the rule is skipped, the match
  attribute is unknown. Citations quote the tagged object verbatim.
- **Never decoded here.** These derivations do not call `decode_js`, whose Python values (`nan`,
  `UNDEFINED`, `TypedArray`) have no canonical JSON form. A future normalizer that needs decoded
  values ships as a new version and takes the decoder from a module that does not depend on the
  adapters.

## Normalizers

Plan §5.2: set-like lists are sorted in UTF-16 order and their original order is kept in an `aux`
field; noisy floats hash a rounded form; volatile fields stay available but are not hashed; fields
with an unexpected shape are copied unchanged. The normalizers of `env.navigator`, `env.uach`,
`env.screen`, `render.canvas2d`, `render.fonts` and `audio.offline.compressor` handle registry
versions 1 and 2 (version 2 is the W9 contract §2 shape), the others version 1; other versions fall
back to `norm-generic-v1`.

| Id                                 | Changes                                                                                                                                                  | Aux (not hashed)                                                                                       |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `norm-generic-v1`                  | none (all other signals)                                                                                                                                 | —                                                                                                      |
| `norm-env.navigator-v1`            | `plugins` as a set (names, or version 2 objects sorted by canonical JSON), `mimeTypes` sorted; `ua` = parsed user agent (`ua-parse-v1`)                  | `onLine`, `pluginsOrder` (names), `mimeTypesOrder`, `ua`                                               |
| `norm-env.uach-v1`                 | `brands` and `fullVersionList` as sorted `brand/version` strings, `formFactors` sorted, at the top level and inside `highEntropy` and `highEntropyExtra` | the reported orders (`brandsOrder`, `highEntropyBrandsOrder`, `highEntropyExtraFullVersionListOrder`…) |
| `norm-env.screen-v1`               | `refreshRateHz` snapped to the nearest common rate within 5 %, else rounded                                                                              | window size and position, `visualViewportScale`, orientation, `refreshRateHzExact`                     |
| `norm-env.device-apis-v1`          | none                                                                                                                                                     | `battery`, `pressure`, `gamepads`, `devicePosture`, `windowControlsOverlay`                            |
| `norm-render.canvas2d-v1`          | `variants` keyed by name, `name#run` for repeated runs                                                                                                   | `variantsOrder`, `knownAnswerDeviation`, `crossSiteDiffers`, `crossSiteVariants`                       |
| `norm-render.webgl-params-v1`      | `extensions` of the WebGL 1 context and of `webgl2` sorted                                                                                               | `extensionsOrder`, `webgl2ExtensionsOrder`                                                             |
| `norm-render.fonts-v1`             | measurements as reported; `detected` = installed families (`fonts-detected-v1`), sorted                                                                  | `detected`                                                                                             |
| `norm-audio.offline.compressor-v1` | `sumAbs` as 7-decimal text (round half to even on the exact double)                                                                                      | `sumAbsExact`, `pcmSha256` (the sample hash would undo the rounding)                                   |
| `norm-audio.live.props-v1`         | none                                                                                                                                                     | `outputLatency`, `initialState`                                                                        |
| `norm-audio.speech-voices-v1`      | `voices` sorted by `voiceURI`, `name`, `lang`                                                                                                            | `voicesOrder`, `waitedMs`, `voicesChangedFired`                                                        |
| `norm-net.tls.clienthello-v1`      | GREASE values → `0x0A0A` in ciphers, groups, key shares, versions, extensions; `extensionsSorted` added                                                  | `extensions` (wire order, shuffled by Chrome 110+), `paddingLength`                                    |

The normalizers follow the raw shapes of the W9 contract §2, which W1 and W2 implement (field
list in [W5-contract.md §5](../../docs/proposals/W5-contract.md)), and copy anything else
unchanged. Shared readers in `nunchi_analysis.normalize`:

- `webgl_identity(raw)` (`render.webgl-params`, one WebGL 1 context in FingerprintJS's shape):
  `unmaskedVendor` and `unmaskedRenderer`, else `vendor` and `renderer` (Gecko, where
  `debugRendererInfo` is `skipped`, reports the unmasked values through `VENDOR` and `RENDERER`);
  tagged values count as absent;
- `font_probe(raw)` and `detected_fonts(raw)` (`fonts-detected-v1`, `render.fonts`): over every
  probe set (`probeSets`), a family of an offset set is installed when any of its three
  `[width, height]` measurements differs from the base family's own size (`baseline`, bases
  `monospace`, `sans-serif`, `serif`), as FingerprintJS and ClientJS decide; a family of the
  ThumbmarkJS set when its width equals none of the base widths. A family any set finds counts;
  measurements of another shape are left out.

## L1 signal hash (`signal-hash-v1`)

`digest("signal-hash-v1", {"fields": hashed, "id": signal id, "norm": normalizer id, "v": v})`
per record and context. `hashed` is the normalized fields minus `aux`.

## L2 browserFP (`browser-fp-v1`)

Components, per signal of `env.navigator`, `env.hardware`, `env.screen`, `env.intl`,
`render.canvas2d`, `audio.offline.compressor` (primary context, window first):

- the L1 hash when the collector succeeded;
- `err:<ErrorName>` when it failed with an error other than a timeout (deterministic failures such
  as a missing API are part of the browser's identity);
- `null` when absent, skipped or timed out.

The list is limited to client signals of stability S or M whose raw shape is fixed by registry
0.2.0 or the implemented SDK collector, or trivially stable, so that the value does not move
between visits. More signals join in a later `browser-fp` version once their shapes are declared.

## L3 deviceFP (`device-fp-v1`)

Values every browser on the same device reports alike: OS family (user agent), screen
`[width, height, colorDepth]`, time zone, logical cores, touch points, GPU vendor family
(`gpu-vendor-v1` on `webgl_identity`'s renderer and vendor) and CPU architecture (NaN sign byte of
`engine.math`: 255 → x86, 127 → ARM). GPU models are left out because Firefox and Brave rewrite
them. The IP prefix the plan lists under L3 is left out as well: §5.2 classes IP as volatile and
excludes it from browser and device fingerprints.

## L4 networkFP (`network-fp-v1`)

`ja4` (TLS ClientHello), `akamaiH2` (HTTP/2 settings and pseudo-header order) and `p0f` (raw
signature of the TCP SYN), as computed by the capture server (`derived/network.json`). JA4T and
JA4H are left out: they need the optional JA4+ adapters, and a layer must not depend on a
deployment option. Behind a load balancer or CDN the SYN never reaches the capture server, so
`p0f` is missing and the layer is not `complete`; over HTTP/1.1 the same holds for `akamaiH2`.

## Layer documents

Each layer is `{"algo", "complete", "components", "missing", "value"}`; `value` is the digest of
the sorted component map and `null` only when no component was observed.

## Registry-declared derivations

| Slot                           | Id                 | Value                                                                                       |
| ------------------------------ | ------------------ | ------------------------------------------------------------------------------------------- |
| `env.screen:taskbarInsets`     | `screen-insets-v1` | `{top, right, bottom, left}` = screen minus available area per edge; `null` without offsets |
| `env.screen:browserChrome`     | `window-chrome-v1` | `{width, height}` = outer minus inner window size                                           |
| `render.canvas2d:noiseVerdict` | `canvas-noise-v1`  | `per-call` (record runs or a variant's runs differ), `per-site` (cross-site differs), `none`, or `unknown` |

`canvas-noise-v1` returns `none` only when at least two runs agreed and the known-answer pattern
was exact; noise without a determined scope, or a single run, is `unknown`.

Not implemented yet: `sha256-v1` (`pcmSha256`, `variantHashes`) needs blob resolution from the
bundle, and `audio-cpu-class-v1` needs reference values per CPU class from lab fixtures.
