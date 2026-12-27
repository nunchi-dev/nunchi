# Derivations in suite `derive-v1`

Every value below is a pure function of the raw records of one session. Ids are frozen once on
`main` ([versioning rules](api.md#versioning-rules)); the golden bundle
`tests/golden/derive-v1/chrome-windows` pins the whole suite byte for byte. Suite `derive-v2` runs
the same derivations plus the consistency rules ([rules.md](rules.md)). Suite `derive-v3` adds the
normalizers of [suite `derive-v3`](#suite-derive-v3) (issue #84), suite `derive-v4` the one of
[suite `derive-v4`](#suite-derive-v4) (issue #83), suite `derive-v5` the one of
[suite `derive-v5`](#suite-derive-v5) (issue #50), suite `derive-v6` the blob hashes of
[suite `derive-v6`](#suite-derive-v6) with rule set `rules-v2`, and suite `derive-v7` the PNG
cores of [suite `derive-v7`](#suite-derive-v7).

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
| `norm-env.uach-v2`                 | version 1, with a brand list that holds anything but strings copied unchanged (`derive-v2`)                                                             | as version 1                                                                                           |
| `norm-env.screen-v1`               | `refreshRateHz` snapped to the nearest common rate within 5 %, else rounded                                                                              | window size and position, `visualViewportScale`, orientation, `refreshRateHzExact`                     |
| `norm-env.device-apis-v1`          | none                                                                                                                                                     | `battery`, `pressure`, `gamepads`, `devicePosture`, `windowControlsOverlay`                            |
| `norm-render.canvas2d-v1`          | `variants` keyed by name, `name#run` for repeated runs                                                                                                   | `variantsOrder`, `knownAnswerDeviation`, `crossSiteDiffers`, `crossSiteVariants`                       |
| `norm-render.webgl-params-v1`      | `extensions` of the WebGL 1 context and of `webgl2` sorted                                                                                               | `extensionsOrder`, `webgl2ExtensionsOrder`                                                             |
| `norm-render.fonts-v1`             | measurements as reported; `detected` = installed families (`fonts-detected-v1`), sorted                                                                  | `detected`                                                                                             |
| `norm-audio.offline.compressor-v1` | `sumAbs` as 7-decimal text (round half to even on the exact double)                                                                                      | `sumAbsExact`, `pcmSha256` (the sample hash would undo the rounding)                                   |
| `norm-audio.live.props-v1`         | none                                                                                                                                                     | `outputLatency`, `initialState`                                                                        |
| `norm-audio.speech-voices-v1`      | `voices` sorted by `voiceURI`, `name`, `lang`                                                                                                            | `voicesOrder`, `waitedMs`, `voicesChangedFired`                                                        |
| `norm-audio.speech-voices-v2`      | version 1, where a `voiceURI`, `name` or `lang` that is no string sorts like an empty one (`derive-v2`)                                                  | as version 1                                                                                           |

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

### Server records

The capture server writes one record per server-captured signal to `network/signals.jsonl`
(W3, `ingest/records.go`). A per-connection record holds its primary connection's fields at
the top level and the reserved bookkeeping members `connId` (random per connection) and
`connections` (every connection's fields again, each with its id). Many fields change with
every connection (sequence numbers, timestamps, GREASE values, padding, resumption state) or
with the route (the observed TTL, MSS clamping). The normalizers below therefore keep every
member but hash an allowlist (`hashed`) of what the client's own stack decides; every other
field is aux, a member a capture adds later included. The same browser hashes alike on every
connection and visit.

| Id                                                                                                             | Hashed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Not hashed (aux)                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `norm-net.tls.clienthello-v1`                                                                                  | record and handshake versions, cipher suites, supported groups, key share groups and key shares (group, length), signature algorithms (and `…Cert`), supported versions, ALPN, EC point formats, `sniPresent`, PSK key exchange modes, certificate compression, ALPS, delegated credentials, record size limit, compression methods, malformed extensions, trailing data, with GREASE values → `0x0A0A`; `extensionsSorted` (sorted, without padding 21, pre_shared_key 41 and early_data 42, which follow the hello's length and the session cache); `echSuite` (ECH type, KDF, AEAD) | `extensions` (wire order, shuffled by Chrome 110+, GREASE normalized), `ech` (a GREASE ECH draws its config id and lengths), `paddingLength`, `records`, session id and ticket lengths, PSK identities, early data, bookkeeping       |
| `norm-net.tls.resumption-v1`                                                                                   | negotiated `tlsVersion`, `cipherSuite`, `alpn`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `resumed`, session id and ticket lengths, PSK identities, early data (they follow the session cache), bookkeeping                                                                                                                     |
| `norm-net.tcp.syn-v1`                                                                                          | `ipVersion`, `initialTtl` (the observed TTL or hop limit rounded up to 32, 64, 128 or 255, as p0f guesses it), `df`, `ipOptionsLength`, `window`, `windowScale`, `optionKinds` (wire order), `flags`, `hasPayload` (a Fast Open SYN carries data of any length); DF exists in IPv4 only, so the IPv4 and IPv6 SYNs of one stack hash apart                                                                                                                                                                                                                                             | observed `ttl` and `mss` (the route and MSS clamping), `tos` (routers re-mark it), `ipId`, `flowLabel`, `seq`, timestamps, `payloadLength`, `synCount`, bookkeeping                                                                   |
| `norm-net.http2.frames-v1`                                                                                     | `clientSettings` (the entries of each SETTINGS frame that is not an acknowledgement), `windowUpdates`, `priorities`, `pseudoHeaderOrder` (from `headers` unless at the top level): what the Akamai HTTP/2 fingerprint reads                                                                                                                                                                                                                                                                                                                                                            | `frames` and `settings` (where the acknowledgement falls depends on when the server's SETTINGS arrived), `headers` (fields, HPACK representations, stream id and priority follow the request), `trailingBytes`, `errors`, bookkeeping |
| `norm-net.http.headers-v1`                                                                                     | `protocol`, `method`, `lineEnding`; `headerNames` (wire order and letter case, pseudo-headers included) without cookies, referrers, origins, credentials, body and range headers, cache validators and controls, Fetch metadata, prefetch markers, the SDK's `Nunchi-Nonce` and client hints beyond `sec-ch-ua`, `-mobile` and `-platform`; `headerValues` (by lower-case name, the first value of User-Agent, Accept, Accept-Encoding, Accept-Language, those three client hints, Upgrade-Insecure-Requests, DNT, Sec-GPC)                                                                                      | `target`, `headers`, `complete`, bookkeeping                                                                                                                                                                                          |
| `norm-net.ip.intel-v1`                                                                                         | `asn`, `asnType`, `country`, `tor`, `vpn`, `proxy`, `hosting`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | the address, `ipVersion`, `prefix`, `asOrg`, `asNetwork`, city, coordinates, accuracy, `sources` (refreshed files), bookkeeping                                                                                                       |
| `norm-css.nojs-probes-v1`                                                                                      | `catalog`, `version`, `bits` (the bits of the probe loads that hit, sorted)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `loads` (paths with the page's nonce, client addresses, request headers)                                                                                                                                                              |
| `norm-css.nojs-probes-v2`                                                                                      | as v1; when a load is the page's `cutoff` load (issue #83), `catalog`, `version` and `cutOff` only, so that every cut-off set hashes alike (`derive-v4`)                                                                                                                                                                                                                                                                                                                                                                                                                               | as v1, and `bitsLoaded` (the bits that hit before the cut)                                                                                                                                                                            |
| `norm-css.nojs-probes-v3`                                                                                      | as v2; of each container measurement of catalog `nunchi-css` v1 whose control and two or more intervals loaded (issue #50), only the interval whose last load came last, in the order of the loads; nothing settles when a canary loaded (`derive-v5`)                                                                                                                                                                                                                                                                                                                                 | as v2, `bitsLoaded` (every bit that hit) and `settled` (measurement to final bit) when it settled one                                                                                                                                 |
| `norm-net.rtt-v1`, `norm-net.dns.resolver-v1`, `norm-net.http3.quic-v1`, `norm-storage.session-correlation-v1`, `norm-media.ice-v1` | nothing: per-visit observations hash their presence until stable members are declared (QUIC is fingerprinted by `ja4Quic` in `derived/network.json`)                                                                                                                                                                                                                                                                                                                                                                                                                                   | everything                                                                                                                                                                                                                            |

### Suite `derive-v3`

`derive-v3` is `derive-v2` with these client normalizers (issue #84). Two signals list sets in an
order that changes between visits of one browser; the others hold a count, a time, a sample or a
random value of the visit (or of the visitor) next to what the browser or the device decides. Like
the server records', the last six hash an allowlist of their top-level fields, and every other
top-level field, including one a collector adds later, is aux. Inside the items of a hashed list
(an offer, a device, a sensor), only the fields named below are left out, and the rest is hashed;
a collector that adds one changes the raw shape, which takes a new registry version and so the
generic normalizer until a normalizer for it is written. An error hashes by its `name`: its
`message` can name a duration or a value of the visit.

| Id                           | Hashed                                                                                                                                                                                                                                                              | Not hashed (aux)                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `norm-env.api-surface-v1`    | everything, with `globalInterfaces`, `navigatorPrototype`, `elementPrototype`, `htmlElementPrototype`, `documentPrototype` and `cssProperties` sorted (Firefox lists its global interfaces in another order at nearly every visit)                                  | the reported orders (`globalInterfacesOrder`…)                                                                               |
| `norm-render.webgpu-v1`      | everything, with `wgslLanguageFeatures` and each adapter's `features` sorted (Chromium lists its features in one of two orders)                                                                                                                                     | `wgslLanguageFeaturesOrder`, `adapterFeaturesOrder` (one per adapter, `null` without a list)                                 |
| `norm-engine.timers-v1`      | `minStepMs` as 3-decimal text (the timer's resolution), `crossOriginIsolated`, `sharedArrayBuffer`                                                                                                                                                                  | `minStepMsExact`, `steps`, `timeOrigin`, `clockOffsetMs`, `frameIntervalsMs`                                                 |
| `norm-media.sdp-v1`          | `offers`, each SDP with the values made up for each connection replaced by placeholders (`sdp_without_ids`); `certificates`                                                                                                                                         | `offersExact` (the offers as created)                                                                                        |
| `norm-env.storage-v1`        | `apis`, `persisted`, `cookieEnabled`, `available`, `quotaError`                                                                                                                                                                                                     | `usage` (the bytes the site has stored) and `quota` (Chromium grows it with them)                                            |
| `norm-hw.device-list-v1`     | the devices in the order listed, without `deviceId` and `groupId` of media devices and `id` of Bluetooth devices and MIDI ports (made up for each site and private session) and without `serialNumber` of USB devices (it names one device, not its kind); `errors` | `mediaDevicesExact`, `bluetoothExact`, `midiExact`, `usbExact`                                                               |
| `norm-hw.generic-sensors-v1` | per sensor, every field but `observedHz` and `error`: `sensor`, `present`, `policyAllowed`                                                                                                                                                                          | `sensorsExact` (with `observedHz`, how many readings came in 300 ms, and `error`: see below) |
| `norm-hw.motion-sensors-v1`  | `permissionRequired`, `policyAllowed`, `sampled`                                                                                                                                                                                                                    | the samples, their counts and columns                                                                                        |

`sdp_without_ids(sdp)` replaces the session id and version of `o=`, `a=ice-ufrag`, `a=ice-pwd`, the
DTLS fingerprint of `a=fingerprint` (its hash algorithm stays), the SSRCs and values of `a=ssrc`
(the attribute name stays) and `a=ssrc-group`, `a=msid`, the stream ids of `a=msid-semantic` (`*`
stays) and `a=candidate`. Every other line, the order of the lines and the line endings stay:
codecs, fmtp, extmap ids, ICE options. `tests/golden/derive-v3/per-visit` pins the suite.

The `error` of a sensor holds either what its constructor or `start()` threw, which is the same at
every visit, or an error event, which the collector keeps only when it comes within its 300 ms. One
field holds both, so `norm-hw.generic-sensors-v1` leaves it out, and a browser told apart only by
the constructor's error hashes alike with the others. Hashing that error alone needs the SDK to
send the two in fields of their own, which is a new raw shape.

`audio.live.fft` and `hw.pointer` keep the generic normalizer: what a normalizer could leave of
them, the sample rate and `maxTouchPoints`, is in `audio.live.props` and `env.hardware` already,
and the bin count is `null` when the tone came after the collector stopped waiting. The worker
leaves both out (`PER_VISIT`).

Some hashed values are decided by the page rather than the browser: `crossOriginIsolated` and with
it `minStepMs` follow the page's COOP and COEP headers, and `policyAllowed` its Permissions-Policy.
One browser hashes alike on pages that send the same headers. With Firefox's fingerprinting
protection the timer steps are coarse enough that `minStepMs` can be `null` (no step within the
collector's 25 ms) at one visit and a number at the next. Neither was measured on real browsers.

### Suite `derive-v4`

`derive-v4` is `derive-v3` with `norm-css.nojs-probes-v2` for `css.nojs-probes` (issue #83). When
the SDK's time limit removes the CSS probes before their loads are over, it requests the catalog
version's `cutoff` URL. How many loads came before that depends on the link, not on the browser, so
a set with that load hashes as its catalog, version and `cutOff` alone: alike on every cut-off
visit, and apart from every complete set. The bits that hit move to `bitsLoaded`, which is aux. A
set without the cut-off load hashes the members of `norm-css.nojs-probes-v1`.
`tests/golden/derive-v4/cut-off` pins the suite.

### Suite `derive-v5`

`derive-v5` is `derive-v4` with `norm-css.nojs-probes-v3` for `css.nojs-probes` (issue #50).
Firefox can lay a text measurement out once before its fonts are ready and then again, so the
page loads two intervals of one measurement (`measure.serif-ch`, `measure.monospace-ch`), and
whether the first layout's interval reaches the network varies from visit to visit. The
normalizer keeps, of each such measurement, the interval whose last load came last in the capture
server's record order, as W4's decoding algorithm `css-probe-bits-v2` settles it; the bits that
hit stay whole in `bitsLoaded`, which is aux. A layout that goes back to an interval it left
(A, B, A) records A once, before B, and settles on B; and the records of a session's pages come
together, so a later page closed before its final layout can settle on its first. Such a value is
wrong without a sign beyond `unstable`, which stays in the decoded set. The measurements and
canaries of catalog `nunchi-css` v1 are a pinned table, checked against the generated catalog and
W4's decode vectors. A set with no such measurement hashes as in `norm-css.nojs-probes-v2`.
`tests/golden/derive-v5/settled` pins the suite.

### Suite `derive-v6`

`derive-v6` is `derive-v5` with the registry derivations `sha256-v1` (see
[Registry-declared derivations](#registry-declared-derivations)), rule set `rules-v2` with its
reference data `reference-v2`, and verdicts `verdicts-v2` ([rules.md](rules.md#rule-set-rules-v2)).
Its normalizers and layer hashes are those of `derive-v5` (`norm-css.nojs-probes-v3` included), so
the fingerprints of a session are the same in both suites. `tests/golden/derive-v6/consistent` (no
hit, every verdict `not-detected`) and `tests/golden/derive-v6/contradictions` (a virtual machine's
GPU, a headless brand and an Apple vendor string under a Chrome user agent) pin the suite, both with
the canvas and audio blobs that `sha256-v1` hashes; one canvas PNG is left out, so one hash is
`null`.

### Suite `derive-v7`

`derive-v7` is `derive-v6` with two normalizers for the PNG cores of `render.canvas2d` version 3
and `render.webgl-image` version 2. Each record lists, in `pngCore`, one entry per variant whose
PNG it emitted: the SHA-256 of the PNG with only its critical chunks (IHDR, PLTE, IDAT, IEND) and
the names of the ancillary chunks left out. Firefox's canvas randomization adds a `deBG` chunk
whose value changes with the session and the site while the pixels stay the same, so `pngSha256`
changed at every session of one Firefox and the core does not. The record holds the chunk's name;
the PNG blob that travels with it still holds its bytes.

| Id                           | Hashed                                                                                                                                                                                                   | Aux (not hashed)                                                                                                    |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `norm-render.canvas2d-v2`    | as `norm-render.canvas2d-v1`, except that a variant with a core in `pngCore` hashes `pngCoreSha256` and `pngExtraChunks` in place of `pngSha256`; a record without cores (versions 1 and 2) as in v1 | as v1, plus `pngCore` and `pngSha256` (the replaced values, by variant name)                                        |
| `norm-render.webgl-image-v1` | everything, with the same replacement for a variant with a core (versions 1 and 2; version 1 has none and hashes as `norm-generic-v1`)                                                                 | `pngCore`, `pngSha256`                                                                                              |

A core entry counts when its `name` is a string listed once, its `sha256` a string and its
`extraChunks` a list of strings; a variant without one keeps its `pngSha256` hashed. The suites
before `derive-v7` do not read the new versions with these normalizers: `norm-render.canvas2d-v1`
lists versions 1 and 2, so a version 3 record falls back to `norm-generic-v1` there, and the
adapters read the variants, which are the same in `render.canvas2d` 2 and 3 and in
`render.webgl-image` 1 and 2. So an SDK upgrade changes the canvas and WebGL image signal hashes of
the same browser once, in every suite, and stored visits from an older SDK differ there once.
Derivations, rules and verdicts are those of `derive-v6`.
`tests/golden/derive-v7/png-core` pins the suite.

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

## L3 deviceFP (`device-fp-v1`, `device-fp-v2`)

Values every browser on the same device reports alike: OS family (user agent), screen
`[long side, short side, colorDepth]` (Android reports width and height in the current
orientation), time zone, logical cores, touch points, GPU vendor family
(`gpu-vendor-v1` on `webgl_identity`'s renderer and vendor) and CPU architecture (NaN sign byte of
`engine.math`: 255 → x86, 127 → ARM). GPU models are left out because Firefox and Brave rewrite
them. The IP prefix the plan lists under L3 is left out as well: §5.2 classes IP as volatile and
excludes it from browser and device fingerprints.

`device-fp-v2` (`derive-v2`) reads the user agent and the GPU's texts with `ua-parse-v2` and
`gpu-vendor-v2`, which know ASCII digits, letters and spaces only. Version 1 also takes those of
other scripts, as the Unicode version of the Python that runs it lists them, so two versions of
Python can disagree on a text that holds one. No browser sends such a text.

## L4 networkFP (`network-fp-v1`)

`ja4` (TLS ClientHello), `akamaiH2` (HTTP/2 settings and pseudo-header order) and `p0f` (raw
signature of the TCP SYN), as computed by the capture server (`derived/network.json`). `p0f`
enters without the route (`p0f_stack_signature`), in the form of p0f's signature database: the
observed TTL and guessed hop count (`116+12`) become the initial TTL (`128`, rounded up to 32, 64,
128 or 255) and the MSS becomes `*`, since MSS clamping on the way rewrites it; the window stays
as p0f writes it (`mss*44`), and the IP version too (DF and the IP id exist in IPv4 only, so the
IPv4 and IPv6 SYNs of one stack differ anyway). The layer document lists the components as hashed.
JA4T and JA4H are left out: they need the optional JA4+ adapters, and a layer must not depend on a
deployment option. Behind a load balancer or CDN the SYN never reaches the capture server, so
`p0f` is missing and the layer is not `complete`; over HTTP/1.1 the same holds for `akamaiH2`.

## Layer documents

Each layer is `{"algo", "complete", "components", "missing", "value"}`; `value` is the digest of
the sorted component map and `null` only when no component was observed. A component whose
canonical JSON is larger than 4 KiB (`MAX_INLINE_BYTES`, for example a time zone a client made
up) is written in its digest form `{"$digest", "bytes"}`: the lowercase hex SHA-256 of the
canonical form and its size. So is a component that holds an object with a `$digest` member,
whatever its size: that name is reserved for the digest form. `value` is still the digest of
the full components.

## Registry-declared derivations

| Slot                           | Id                 | Value                                                                                       |
| ------------------------------ | ------------------ | ------------------------------------------------------------------------------------------- |
| `env.screen:taskbarInsets`     | `screen-insets-v1` | `{top, right, bottom, left}` = screen minus available area per edge; all `null` when `isExtended` (several screens); an axis `null` without its offset or when the offset falls outside `[0, size − available]` (a screen away from the desktop's origin: `availLeft`/`availTop` are desktop coordinates) |
| `env.screen:browserChrome`     | `window-chrome-v1` | `{width, height}` = outer minus inner window size                                           |
| `audio.offline.compressor:pcmSha256` | `sha256-v1` | `raw.pcmSha256` (lowercase hex) when the bundle holds blob bytes that hash to it; `null` when the field is not a SHA-256, the record does not list it in `blobRefs`, the bundle has no such blob, or the stored blob's bytes hash to something else (`derive-v6`) |
| `render.canvas2d:variantHashes` | `sha256-v1` | one `{name, run, png, rgba}` per entry of `raw.variants`, in order: the SHA-256 of the blobs that `pngSha256` and `rgbaSha256` name, each `null` as for `pcmSha256`; `run` only for a repeated variant; entries without a string `name` left out; `null` when `variants` is not a list (`derive-v6`) |
| `render.canvas2d:noiseVerdict` | `canvas-noise-v1`  | `per-call` (record runs or a variant's runs differ), `per-site` (runs agree but the known-answer pattern deviates: noise seeded per site or session), `none`, or `unknown` |

`canvas-noise-v1` needs at least two agreeing runs (record runs, or the runs of one variant) for
`none` and `per-site`; a single run, or no known-answer result, is `unknown`. It does not read
`crossSiteDiffers`: a cross-site frame shares the top-level site that Firefox FPP and Brave key
their noise on, so the collector (W2) dropped that probe.

`screen-insets-v1` and `window-chrome-v1` treat geometry outside the range of a WebIDL `long`
as missing: no browser reports it, and the differences would leave the range of a double.

`sha256-v1` checks the hashes a client claims against the bytes the bundle holds, so its value is
the claimed hash or `null`, never another hash: a record can only name blobs of its own
(`blobRefs`), and a blob is read when it is asked for and hashed once. A damaged blob (bytes that
do not hash to its name) makes its own hash `null` and leaves the rest of the session as it is. `recompute(evidence, blobs=…)` gives an in-memory `Evidence` its blob bytes; without them
every hash is `null`.

Not implemented yet: `audio-cpu-class-v1` needs reference values per CPU class from lab fixtures.
