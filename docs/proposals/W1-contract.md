# W1 contract proposals (SDK core and environment collectors)

Track W1 owns `packages/sdk` core, transport, execution contexts and the env, css, engine,
hardware, consent, storage, ext and behaviour collectors. This file lists the contract and CI
changes W1 needs. The contract owner decides; W1 does not edit `schemas/`, `docs/specs/`,
`docs/adr/`, `.github/`, `registryVersion` or the registry schema.

Status: **done** (decided or applied), **proposed** (needs the contract owner), **for W3/W4**.

## 1. Registry entries of the W1 signals — done

Per the rule being documented in PR #8, each collector PR updates the entries of the signals it
implements, without the `contract` label, and commits the regenerated constants:

| Field         | Change                                                                            |
| ------------- | --------------------------------------------------------------------------------- |
| `status`      | `planned` → `implemented` (39 signals); `ext.dom-traces` stays `research` (T4)    |
| `version`     | 2 for `env.navigator`, `env.uach`, `env.screen` (raw shape changed, W9 §2 "Bump") |
| `timeoutMs`   | the collector's per-run timeout                                                   |
| `params`      | the collector's fixed parameters (probe lists, inputs), equal by test             |
| `raw`         | every raw field with `type`, `nullable`, `unit`, `description`                    |
| `blobs`       | event and sensor streams (`application/vnd.nunchi.events-f64le`)                  |
| `sideEffects` | `engine.context-consistency` gains `must_release_gpu` (it reads WebGL strings)    |

- The raw shapes follow `docs/proposals/W9-contract.md` §2 (fields the FingerprintJS, ThumbmarkJS
  and ClientJS adapters read) and W5's needs (`env.privacy-traces.brave`, `env.intl.timeZone`,
  `engine.math.nanSignByte`). The W9 fields land in the category PRs: the `env.*` entries in #33,
  `css.media-queries` `matches` and `monochrome` in #34, the 32 `engine.math` expressions
  (`params.expressions`) and `engine.wasm` `madd` in #35, `ext.adblock` `probeSet` and
  `blockedSelectors` in #37. #37 embeds FingerprintJS's filter list (MIT); its NOTICE entry comes
  with W9's #21, which should merge first.
- `test/registry.test.ts` compares every collector's `timeoutMs`, `requires`, `repeat` and
  `params` with its entry, so collection parameters cannot drift (ADR 0002 §5).
- `registryVersion` is untouched; contract PR #10 raises it to 0.3.0 and the W1 PRs rebase on it.

## 2. Collect payload and transport

Target: `docs/specs/collect-payload.md` and `schemas/collect-payload.schema.json`, in the
"payload and SDK" contract PR.

### 2.1 Compression signal — proposed

Replace the first bullet of "Transport" with:

> - `POST /collect`, body JSON (CBOR is planned), compressed with `CompressionStream('gzip')`
>   when available. `fetch` marks a compressed body with `Content-Encoding: gzip`.
>   `navigator.sendBeacon` (on `pagehide`, while the payload is unacknowledged) cannot set
>   headers, so beacon URLs carry `?encoding=gzip` for a compressed body and `transport=beacon`.
>   Ingest also accepts a body that starts with the gzip magic number (`1f 8b`) and ignores
>   unknown query parameters.

The SDK already sends exactly this (`core/transport.ts`); the W1 mock ingest accepts all three
signals.

### 2.2 Blob refs are SHA-256 — done

Contract PR #10 enforces `blobs[].ref` and `signalResult.blobRefs` as `^[a-f0-9]{64}$` with
`ref == sha256`. The SDK's `CollectContext.attachBlob({ mediaType, data })` (the API agreed with W2)
resolves to that SHA-256; raw records name their blobs by it, so repeated runs with identical bytes
stay identical. Blobs above 4 MiB fail with `BlobTooLargeError` until an upload endpoint exists
(§2.6).

### 2.3 Values JSON cannot carry (jsvalue) — decided, spec text proposed

Decided: the tagged form of W9 §1.2 (`$js`). The SDK writes it with `core/probe.ts` `encodeJs`
and `jsNumber` (the encoder W2 also uses); W1 collectors use it for `env.network-info`,
`env.device-apis.battery`, `env.uach.highEntropy` and `highEntropyExtra`, `env.intl.numberFormat` and
`collator`, `env.auth-payment.webauthn.clientCapabilities`, `engine.math.results`,
`engine.wasm.relaxed.madd` and the string fields of `env.navigator`.

- Absent values: an unsupported property (`undefined`) is `null`; a member an API omits (a hint
  missing from `getHighEntropyValues`) is omitted from the raw object too. The string fields of
  `env.navigator` are the exception (W9's decision on ADR 0002): they hold exactly what was read,
  a string as is, `{"$js": "undefined"}` for an absent property (or a getter that throws), `null`
  for `null`, and any other value through `encodeJs`.
- An object `encodeJs` does not write out is tagged like a host object,
  `{"$js": "object", "v": "<constructor name, or the type>"}`, and the values around it stay: one
  that contains itself, throws when it is read, uses the member name `$js`, or is nested more than
  32 levels or grown past 10,000 members.
- Strings that are not well-formed (an unpaired surrogate; ingest rejects bodies that are not
  I-JSON with 400) are written as `{"$js": "string", "v": [UTF-16 code units]}` in raw values.
  `core/wire.ts` `toWire` applies this to every raw value of a payload before it is serialised;
  envelope strings (error texts, page fields) and member names get U+FFFD instead, because their
  schema types are plain strings. The plan request's summary is made well-formed before
  `envDigest` is computed, so the digest covers exactly what is sent. Spec text: #44.
- Registry raw-field type: entries holding tagged values document the field as `object` or
  `number` with "jsvalue" in the description. Proposed: add `jsvalue` to the `raw[].type` enum of
  `registry/signals.schema.json` (§4).
- Consumers (W5 normalizers, W9 adapters) decode with `nunchi_analysis.adapters.jsvalue.decode_js`
  before normalising; hashes of normalised values never see the tags.
- `collect-payload.md`, "Number and binary encoding": replace the second bullet

  > Non-finite numbers and large numeric arrays (audio samples, pixel data) are never put in JSON:
  > they travel as blobs (…)

  with

  > Large numeric arrays (audio samples, pixel data, event streams) travel as blobs
  > (`application/vnd.nunchi.pcm-f32le`, `application/vnd.nunchi.rgba8`,
  > `application/vnd.nunchi.events-f64le`, `image/png`, …) identified by SHA-256. Small values
  > JSON cannot carry are written as tagged objects: `{"$js": "number", "v": "NaN" | "Infinity" |
  > "-Infinity" | "-0"}`, `{"$js": "undefined"}`, `{"$js": "<TypedArrayName>", "v": [numbers]}`
  > (special elements as those strings) and `{"$js": "object", "v": "<constructor>"}` for host
  > objects. A raw object never uses `$js` as a member name otherwise.

### 2.4 Context of skipped collectors — proposed

`skipped[]` carries no context, so a worker's `context` or `unsupported` skip would contradict the
window's result for the same id; the SDK therefore reports skips of the window run only. Proposed
schema change (`$defs` of the `skipped` items):

```json
"properties": {
  "id": { "type": "string" },
  "ctx": {
    "enum": ["window", "worker", "sharedworker", "serviceworker", "iframe"],
    "description": "Execution context that skipped the collector; absent means window."
  },
  "reason": { "enum": ["consent", "context", "…as today"] }
}
```

The TypeScript, Go and Python contract types gain the optional field. Once it exists, the SDK
reports worker, service-worker and iframe skips with their `ctx`.

### 2.5 Follow-up payloads and the nonce — proposed (with W3)

One page can send three payloads: the main run, the interaction phase (T2 signals after the first
trusted interaction: `mode: delta`, same `planId` and `envDigest`, new `payloadId`) and the consent
phase (`collectAfterConsent`, T3 signals, `mode: delta`). A nonce reused with a different
`payloadId` is a replay (409). Proposed:

- `collect-payload.md`, "Transport": "The answer to an accepted payload may carry `nonce`, the
  nonce for this page's next payload: `{"status": "stored" | "duplicate", "nonce": "…"}`. The SDK
  uses it for the page's follow-up payloads and otherwise keeps the page nonce."
- `dedup.md`, layer 3: "A follow-up payload of the same page uses the nonce from the previous
  answer."

The SDK already reads `nonce` from the answer (`core/transport.ts` `Ack.nonce`).

### 2.6 Large blobs — open (W3)

Blobs above 4 MiB fail the collector with `BlobTooLargeError`; no W1 signal produces one. When W3
settles `PUT <endpoint>/blobs/<sha256>`, the SDK marks those blobs `encoding: "upload"` and uploads
them before the payload.

## 3. `sharedworker` execution context — proposed

Today the shared-worker snapshot of `engine.context-consistency` reports `ctx: "worker"` and is
told apart by `raw.globalScope` (`"[object SharedWorkerGlobalScope]"`). Proposed: add
`"sharedworker"` to

- `schemas/collect-payload.schema.json` `$defs.signalResult.properties.ctx.enum` (and the
  `skipped[].ctx` of §2.4);
- `registry/signals.schema.json` `$defs.signal.properties.contexts.items.enum`, with
  `engine.context-consistency.contexts` gaining it;
- the generated `RegistryContext` and SDK `ExecContext` types.

## 4. Registry schema — proposed

- `sideEffects` enum: add `writes_storage` (`storage.persistence-audit` writes an audit id to
  localStorage, IndexedDB, Cache Storage and OPFS; `env.privacy-traces` writes and deletes the
  FingerprintJS test cookie) and `starts_sensor` (`hw.generic-sensors` starts Generic Sensor
  objects for 300 ms).
- `raw[].type` enum: add `jsvalue` (§2.3) and `array[]` (tuples such as `[code, key]`,
  `[timeStamp, flag]`, documented as `object[]` today).

## 5. Collection plan and probes — for W3, W4

- Plans may list T2 and T3 ids: the SDK defers T2 signals to the interaction phase and runs T3
  ones only after consent.
- W4's proposed `collection-plan.probes` (token, ICE servers, resolver and CSS probe URLs) reaches
  collectors once W1 adds `CollectContext.plan`, after the field exists.
- `ext.adblock` network baits need a bait path on the server that answers 200 (a 404 is logged to
  the console); until then E1 checks cosmetic filters only.

## 6. CI — browser tests (for the contract owner's `ci.yml` change)

Commands: `pnpm --filter @nunchi/sdk test:browser` builds `dist/` (`tsc -p tsconfig.build.json`)
and runs Playwright, which starts the mock ingest server (`node test/browser/server.mjs`, port
4317) itself. With `CI` set, `playwright.config.ts` uses 2 workers, 1 retry and the GitHub
reporter. Traces and screenshots of failures land in `packages/sdk/node_modules/.cache/playwright`.

```yaml
sdk-browser:
  name: sdk browser tests
  needs: changes
  if: needs.changes.outputs.ts == 'true'
  runs-on: ubuntu-latest
  timeout-minutes: 20
  steps:
    - uses: actions/checkout@v4
    - uses: pnpm/action-setup@v4
    - uses: actions/setup-node@v4
      with:
        node-version: 24
        cache: pnpm
    - run: pnpm install --frozen-lockfile
    - name: Playwright version
      id: playwright
      run: echo "version=$(pnpm --filter @nunchi/sdk exec playwright --version | awk '{print $2}')" >> "$GITHUB_OUTPUT"
    - name: Cache browsers
      id: browsers
      uses: actions/cache@v4
      with:
        path: ~/.cache/ms-playwright
        key: playwright-${{ runner.os }}-${{ steps.playwright.outputs.version }}
    - if: steps.browsers.outputs.cache-hit != 'true'
      run: pnpm --filter @nunchi/sdk exec playwright install --with-deps chromium firefox webkit
    - if: steps.browsers.outputs.cache-hit == 'true'
      run: pnpm --filter @nunchi/sdk exec playwright install-deps chromium firefox webkit
    - run: pnpm --filter @nunchi/sdk test:browser
    - if: failure()
      uses: actions/upload-artifact@v4
      with:
        name: playwright-results
        path: packages/sdk/node_modules/.cache/playwright
        retention-days: 7
```

Add `sdk-browser` to `ci-ok.needs`. No `.gitignore` change is needed.

## 7. Notes for other tracks

- **W2**: Firefox writes engine diagnostics for standard API use that the browser harness allows
  (`KNOWN_ENGINE_WARNINGS`): CompressionStream ("microtasks … reordered"), every deliberate
  `WEBGL_lose_context` release ("WebGL context was lost.") and motion-sensor listeners.
- **W5**: automation emulation leaks seen in the browser tests, candidates for consistency rules
  (plan §5.7 #12, #23): Playwright's user-agent override does not reach Chromium's shared worker
  (`HeadlessChrome` there); its locale override does not reach Firefox's service worker
  (`languages` differ); its WebKit screen emulation does not reach child frames
  (`engine.lie-detection.cleanFrameMismatches` lists `screen.width`, `screen.height`); headless
  Chromium reports `Notification.permission = denied` while `permissions.query` says `prompt`.
- **W5**: `css.layout-defaults` and `css.system-fonts` record `probeBox` (`{width, height}`) and
  `framed` (review findings sdk-env-css-r3-2, r4-2 and r4-3). `probeBox` is the size of a 1000 x 100
  CSS px reference box in the probe root exactly as `getBoundingClientRect` measures it, not
  rounded. The box is larger than every probe: a 100 x 50 box stayed exact under `rotate(0.001deg)`
  in Firefox and `zoom: 1.0001` in Chromium while larger probes moved by a layout unit. Zoom or
  transforms on body no longer reach the probes; on the root element of the SDK's document they
  scale them in every engine, which `probeBox` shows. `probeBox` cannot see zoom applied outside the
  SDK's own document: when the SDK runs in a frame, the embedding page's zoom (on html, body or any
  other ancestor of the iframe) changes text and control geometry while the box still measures 1000
  x 100 in Chromium and Firefox. `framed` is true when the SDK's window is not its own top
  (`window.top`). Root zoom also changes the computed font sizes in Firefox and WebKit (review
  finding sdk-env-css-r4-1): Firefox reports `16.0025px`, `12.995px` and `12.005px` for 16px, 13px
  and 12px at zoom 1.33, WebKit `13.000001px` for the monospace size at 0.8 and `11.999999px` for
  the keyword sizes at 0.9. Every field of both records, the computed font values included, is
  comparable only where `framed` is false and the box is unscaled:
  `|width - 1000| <= 1/64/devicePixelRatio + 2^-14` and
  `|height - 100| <= 1/64/devicePixelRatio + 2^-17`, that is one layout unit and a float32 ulp of
  the size (review finding sdk-env-css-r5-1). `devicePixelRatio` is the field of the same record,
  read with the probes, because a payload of a delta plan may come without `env.screen` (review
  finding sdk-env-css-r6-1); where it is `null` the record is not comparable. The box is not exact
  on every plain page:
  Chromium lays out in device pixels and converts back in float32, so it measures 1000.0000610351562
  x 100.00000762939453 at 175% display scaling and at 90% zoom, and 999.98126 x 99.97938 at a device
  scale of 0.6667.
- **W5**: known blind spot of this gate (review finding sdk-env-css-r4-3). At `devicePixelRatio` 1
  these on the root element pass as unscaled: `zoom` from about 0.999984 to 1.000031, a scale within
  about 1.6e-5 of 1, a rotation or `skewY` under about 0.0009deg and a `skewX` under about 0.009deg;
  the limits shrink in proportion as `devicePixelRatio` grows, and grow in proportion below 1 (a
  page zoomed out in the browser): at 0.8, `rotate(0.001deg)` passes. Firefox stays below them from
  `devicePixelRatio` 1 up (about 8e-6): there a box off by one 1/60 px unit already fails. Inside
  the band a transform changes sizes by half a layout unit or less, and a zoom changes text widths
  by less than one unit (WebKit) and font sizes by their rounding residue. A zoom just below 1 does
  more: it takes a device pixel off control borders in Chromium and WebKit (at `zoom: 0.99999`
  Chromium's input-text is 174.97 x 18.97 instead of 177 x 21), and in Firefox at 125% it changed
  one size by a device pixel.
- **W5**: compare the sizes of these two records in whole layout units, not bit for bit (review
  finding sdk-env-css-r5-2). A translation of the root element moves the probes without scaling
  them: `probeBox` does not show it, and other sizes change by float rounding
  (`html { transform: translateY(0.1px) }`: Chromium's input-text height 21 becomes
  20.999998092651367). The probes do
  not move when the page scrolls, except under a root element with a transform. Round size / unit to
  the nearest integer, where the unit is 1/60 px in Firefox, 1/64 px divided by the record's
  `devicePixelRatio` in Chromium (its layout units are 1/64 of a device pixel) and 1/128 px in
  WebKit (its layout units are 1/64 px, but text widths can lie halfway between two of them: the
  keyword width 145.1015625 is 9286.5/64).
- **W5**: `skippedFonts` in these two records (review finding sdk-env-css-r5-3). `@font-face`
  rules and faces that scripts add apply inside shadow trees too, so a page face named like a font of a
  probe would replace it in the measurement, and laying the probe out would download it. Such probes
  are not measured: their `width` and `height` (or `normalLineHeight`) are `null`, and
  `skippedFonts` lists the fonts, only ones the probes use and as the probes name them. Read those
  `null` sizes as not measured, not as a difference, and compare the other fields. `skippedFonts` is
  empty on most pages and `null` when `document.fonts` cannot be read: then every probe was measured
  and a size may be one of a page font, so the sizes are not comparable. WebKit does not name its
  fallback font, so a page face named Times skips every family and the default line there (listed as
  `-webkit-standard`), and a face whose name contains `math` skips `math` in every engine.
- **W5**: `env.privacy-traces.privateMode` is always `null` from the SDK: a private-mode verdict is
  derived on the server (quota, storage availability), not in the client (ADR 0002).
- **W5**: fields the W9 shapes moved, for the normalizers and rules: `env.uach` version 2 keeps
  `brands`, `mobile`, `platform` and moves `architecture`, `bitness`, `model`,
  `platformVersion` into `highEntropy` and `fullVersionList`, `wow64`, `formFactors` into
  `highEntropyExtra`; `env.navigator` version 2 `plugins` are objects (`name`, `filename`,
  `description`, `mimeTypes`); `css.media-queries` `matches` (query → boolean) replaces
  `matched` (the matched queries are the keys whose value is `true`) and `monochrome` replaces
  `monochromeBits`; `engine.math` `results` are keyed by W9's expression ids (`fpjs.acos`,
  `thumbmark.sin`, …), so math signatures need recomputing; `env.storage` `quotaError` replaces
  `estimateError` and `apis` holds the storage API presence; `env.auth-payment` groups
  `applePay` and `webauthn` (`webauthn.uvpaa` was `platformAuthenticator`).
- **W9**: `storage.persistence-audit.firstPartyId` is server-side (W3), as W9 §2 says.
  `env.storage` requires a secure context, so plain-HTTP pages skip it with `secure-context`.
