# CreepJS: staged port plan (`creepjs-v1`, fidelity A)

- Target: `abrahamjuliot/creepjs` at commit `10aa6724cd33a1015db1574211890518cd04f0cc`
  (2026-06-11; the project publishes no releases or tags, and the npm package `creepjs` is an
  unrelated fork). The commit also holds the built bundle `docs/creep.js` (550,117 bytes), made
  from the same `src/`.
- License: MIT, Copyright (c) 2021 abrahamjuliot. Ported code carries that notice in
  [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) and in the adapter package's copy.
- Name: the project's `TRADEMARKS.md` lets others use the name "CreepJS" only to describe truthfully
  where code comes from (§4.3). Nunchi uses it that way only: in the adapter id, the signal id and
  the text that says what they reproduce, never as the name of a feature or page of its own.
- Status: in progress. The port was deferred after M1 (main session, 2026-12-02); on 2026-12-17 the
  maintainer asked for the full port, in stages. This page is stage 1: the plan the later stages
  follow. The id `creepjs-v1` stays reserved until stage 6 registers the adapter.

## What the FP ID is

`src/creep.ts` collects a loose fingerprint `fp`, builds from it a `creep` object, and shows
`hashify(creep)` as the "FP ID": the lower-case hex SHA-256 of the UTF-8 bytes of
`JSON.stringify(creep)` (`src/utils/crypto.ts`). The loose hash `hashify(fp)` and the fuzzy hash
(`getFuzzyHash`) are other values; `creepjs-v1` reproduces the FP ID only.

`creep` has eleven sections and a constant, in this member order (the order `JSON.stringify` writes):

| Member                | Value                                                                                                                                                                                                                                                                                                                  | Dropped (`undefined`) when                                                                                    |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `navigator`           | `bluetoothAvailability`, `device`, `deviceMemory`, `hardwareConcurrency`, `maxTouchPoints`, `oscpu`, `platform`, `system`, `userAgentData` (sorted keys, without `brandsVersion` and `uaFullVersion`), `vendor`                                                                                                        | the module failed, or its `lied`                                                                              |
| `screen`              | `height`, `width`, `pixelDepth`, `colorDepth`, `lied`                                                                                                                                                                                                                                                                  | `lied`, privacy resistance (Tor Browser or Firefox RFP), `LowerEntropy.SCREEN`, or an untrusted worker locale |
| `workerScope`         | `deviceMemory`, `hardwareConcurrency` (both left out under Brave's protection), `language`, `platform`, `system`, `device`, `timezoneLocation`, `webglRenderer` and `webglVendor` (only when the GPU name's confidence is not `low`), `userAgentData`                                                                  | no worker answered, or its `lied`                                                                             |
| `media`               | the media module's result, **with its `$hash`** (the module result's own `hashify`)                                                                                                                                                                                                                                    | the module failed                                                                                             |
| `canvas2d`            | `lied` and the four data URLs (`dataURI`, `paintURI`, `textURI`, `emojiURI`) unless `lied`; `textMetricsSystemSum` and `emojiSet` unless `liedTextMetrics`                                                                                                                                                             | the module failed                                                                                             |
| `canvasWebgl`         | the whole WebGL result with `pixels`/`pixels2` replaced by their hashes and its `$hash`, or only `extensions`, `gpu`, `lied`, `parameterOrExtensionLie` when the 2D canvas lied or `LowerEntropy.CANVAS`; `parameters` with the compressed GPU name; a Brave branch keeps only the parameters Brave does not randomize | the module failed, `lied`, or `LowerEntropy.WEBGL`                                                            |
| `cssMedia`            | ten media features read through CSS rules, and `screenQuery` (dropped under privacy resistance, `LowerEntropy.SCREEN` or `.IFRAME_SCREEN`, or an untrusted worker locale); `colorScheme` dropped under Brave's protection                                                                                              | the module failed                                                                                             |
| `css`                 | `css.system.fonts`: the system fonts from computed styles in CreepJS's hidden iframe                                                                                                                                                                                                                                   | the module failed                                                                                             |
| `timezone`            | `locationMeasured` (dropped for an untrusted worker locale) and `lied`                                                                                                                                                                                                                                                 | the module failed, `lied`, or `LowerEntropy.TIME_ZONE`                                                        |
| `offlineAudioContext` | the audio module's result, **with its `$hash`**                                                                                                                                                                                                                                                                        | the module failed, its `lied`, or `LowerEntropy.AUDIO`                                                        |
| `fonts`               | `fontFaceLoadFonts`: the names whose `FontFace` loaded from `local()`                                                                                                                                                                                                                                                  | the module failed, its `lied`, or `LowerEntropy.FONTS`                                                        |
| `forceRenew`          | the number `1737085481442` (a constant the author changes to renew every FP ID)                                                                                                                                                                                                                                        | never                                                                                                         |

An untrusted worker locale means the worker's currency locale and its `Intl` locale disagree with
the language it reports (`localeEntropyIsTrusty`, `localeIntlEntropyIsTrusty` in
`src/worker`, applied by `hardenEntropy`).

## How CreepJS gets there

The run has four phases (`src/creep.ts`), and three kinds of state shared between modules decide
most of the sections:

1. **On import**, `src/lies` builds a hidden iframe (`PHANTOM_DARKNESS`, kept in the page as
   `PARENT_PHANTOM`) and runs its tampering checks on 39 interfaces (`searchLies`: property
   descriptors, `toString` forms, prototype chains, proxies and the like), filling `lieProps`, a map
   from `Interface.member` to the lies found. Modules read `lieProps` to set their `lied`.
2. **In parallel**, `getBestWorkerScope` (service worker first, then shared, then dedicated: the first
   one that answers) and eighteen modules: voices, audio, WebGL, 2D canvas, window features, HTML
   element version, CSS, CSS media, screen, maths, console errors, time zone, DOMRect, fonts, media,
   SVG, resistance and `Intl`. Modules also add lies of their own (`documentLie`, for example a
   `matchMedia` answer that disagrees with `screen.width`) and set the `LowerEntropy` flags: audio
   (`AUDIO`), speech (`TIME_ZONE`, when the default voice's language is not the locale's), screen
   (`SCREEN`), WebGL (`WEBGL`), fonts (`FONTS`), 2D canvas (`CANVAS`) and CSS media (`IFRAME_SCREEN`).
3. **Then** the navigator module, which compares its values with the worker's.
4. **Then** headless and engine features, the lie list, the "trash" list and captured errors, none
   of which `creep` reads.

Brave detection (`braveBrowser`, `getBraveMode`) runs once before phase 2, and `creep` reads its
result; privacy resistance comes from the resistance module of phase 2.

Only after all four phases does `creep.ts` assemble `creep`, so a flag set late in phase 2 still
drops a section.

## How the port is split: the browser measures, Python decides

An adapter runs on the server over stored evidence and can be re-run on old sessions
([README](README.md)). The port keeps to that: the SDK records **what the browser returned and the
answers of checks only a browser can make**; Python reproduces **every decision CreepJS takes on
them**.

| Kind of step                       | Examples                                                                                                                                                                          | Where                                                                              |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| A browser API's answer             | `navigator.platform`, `screen.width`, `getHighEntropyValues`, `permissions.query` states, `FontFace.load` results, WebGL `getParameter`, audio buffers                            | SDK, raw fields                                                                    |
| A check that needs the live object | the 39 interfaces' tampering checks, a `matchMedia` query built from a measured value, `measureText('')` metrics, the hidden iframe's values                                      | SDK, raw fields (the check's own result, such as a list of lie names or a boolean) |
| Pixels and samples                 | the four 2D canvas images, the WebGL images and pixel reads, the audio buffer                                                                                                     | SDK, blobs (PNG bytes kept losslessly, as for the other fidelity-A adapters)       |
| CreepJS's verdicts on them         | `lied` per section, the `LowerEntropy` flags, Brave mode, privacy resistance, locale trust, "trash"                                                                               | Python                                                                             |
| CreepJS's string processing        | `getOS`, `getUserAgentPlatform`, brand compression, `compressWebGLRenderer`, `getWebGLRendererConfidence`, `getGpuBrand`, `computeWindowsRelease`, Brave's unprotected parameters | Python                                                                             |
| Assembly and hash                  | inner `$hash` values, `creep`, `JSON.stringify` with JavaScript's number and string rules ([`jsvalue.py`](../../analysis/src/nunchi_analysis/adapters/jsvalue.py)), SHA-256       | Python                                                                             |

The raw fields never hold a CreepJS verdict, so a corrected decision ships as `creepjs-v2` over the
same evidence (versioning rule of the README). Where a verdict depends on a value CreepJS compares
with a table (known audio sums, known canvas pixel patterns, known WebGL capabilities), the table
is ported with the decision.

### One signal for the whole procedure

The SDK records it as **one new signal, `engine.creepjs`** (category `engine`, contexts `window`,
with the worker scope inside its raw value), rather than as `creepjs` variants of the existing
signals that the earlier gap analysis listed:

- The sections share one run's state: `lieProps`, the hidden iframe, the worker scope and the
  `LowerEntropy` flags. Split across signals, they would be measured at different moments by
  different collectors, and the adapter could not tell whether they came from one run.
- CreepJS's images, audio graph, font list and worker messages are its own; they share no drawing
  with the existing variants, so variants would only add entries to signals whose collectors other
  work is changing (`render.canvas2d`, `engine.lie-detection`, `engine.context-consistency`).
- One collector under `packages/sdk/src/collectors/engine/creepjs/` touches the shared files only
  where every new signal does: `registry/signals.yaml`, the generated `signals.ts` and the engine
  collector index.

The signal starts with `status: planned` and off by default (`params`), and the registry entry
states its cost once stage 5 has measured it. It asks for no permission: `permissions.query` only
reads states, `bluetooth.getAvailability` and `navigator.gpu.requestAdapter` prompt nobody, and
`speechSynthesis.getVoices` lists voices. It registers no service worker of its own: CreepJS tries a
service worker first, and the collector uses the SDK's existing worker host (`src/workers`) in the
same order, recording which scope answered, so that the adapter can note a run where the page
offered fewer scopes than CreepJS would have tried.

## Stages

Each stage is its own pull request, reviewed before it merges, in this order. Stages 2 and 3 do not
depend on the SDK and can run alongside stage 4.

| Stage | Pull request                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Depends on                                                                                   | Done when                                        |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 1     | This plan (`docs/adapters/creepjs.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                  | –                                                                                            | reviewed                                         |
| 2     | **Reference runs and assembly.** A generator runs the pinned `docs/creep.js` in the golden-vector image (Chromium, Firefox, WebKit; requests outside the lab origin aborted) and stores `window.Fingerprint` (the loose `fp`), `window.Creep` and the FP ID. Python `assemble(fp) -> creep` and the hash reproduce `window.Creep` and the FP ID from `fp` bit for bit. Files: `analysis/tests/adapters/golden/creepjs/`, `analysis/src/nunchi_analysis/adapters/creepjs/assemble.py`    | 1                                                                                            | the three engines' FP IDs match                  |
| 3     | **CreepJS's string functions in Python.** `getOS`, `getUserAgentPlatform`, brand compression, `compressWebGLRenderer`, `getWebGLRendererConfidence`, `getGpuBrand`, `computeWindowsRelease`, Brave's unprotected parameters, and the tables the verdicts use. A differential test runs the pinned TypeScript functions in Node over a corpus (user agents and WebGL renderer strings from the golden vectors, the registry fixtures and generated edge cases) and compares every output | 1                                                                                            | every corpus entry matches                       |
| 4     | **Registry entry and SDK collector, part A.** `engine.creepjs` in the registry; the collector's tampering checks (39 interfaces and the hidden iframe), worker scope, navigator, screen, time zone, CSS media, CSS system fonts, media, voices (for `TIME_ZONE`) and Brave detection, recorded as the raw fields above                                                                                                                                                                  | 1; rebased after the open pull requests that change `registry/signals.yaml` and `signals.ts` | unit and browser tests pass in the three engines |
| 5     | **SDK collector, part B.** 2D canvas (four images, text metrics, emoji set), WebGL (images, pixel reads, parameters, extensions, the worker's OffscreenCanvas strings), offline audio, `FontFace` fonts; the collector's time measured and written to the registry entry                                                                                                                                                                                                                | 4                                                                                            | browser tests pass; cost recorded                |
| 6     | **The adapter `creepjs-v1`.** Raw fields to the verdicts and loose sections (stage 3's functions), then stage 2's assembly; `requires.json`, `Missing` reasons per section, registration in `registry.py`, docs                                                                                                                                                                                                                                                                         | 2, 3, 4, 5                                                                                   | adapter tests and the fuzz test pass             |
| 7     | **Golden vectors.** Stage 2's generator also runs the SDK in the same page and stores its payload and blobs; the adapter reproduces CreepJS's FP ID from the SDK's evidence in the three engines. Only then does the demo show the FP ID beside the other service fingerprints                                                                                                                                                                                                          | 6                                                                                            | the FP IDs match bit for bit                     |

Stage 2 comes first because it splits the problem in two: once `fp → FP ID` is exact, a later
mismatch can only come from the raw fields or the verdicts, never from the assembly.

## Risks and open questions

- **Engines in the container.** Firefox has no WebGL in the golden-vector image, so its
  `canvasWebgl` is `undefined` there; real Firefox values come from the PC checks the project runs
  later. A browser with no shared or service worker in the container takes the dedicated scope.
- **Session noise.** Firefox seeds canvas noise per session; CreepJS and the SDK run in the same
  page in stage 7, so they see the same seed. Whether CreepJS's own noise checks (`lied` on the 2D
  canvas, audio sample noise) fire on such noise is part of what stage 2 records.
- **Two runs in one page.** In stage 7 the SDK collector and CreepJS each build a hidden iframe and
  run the same checks; the generator loads them in a fixed order and records it, and a check whose
  answer depends on the other's presence is a finding to report, not to hide.
- **A new pinned commit.** CreepJS changes `forceRenew` and its tables between commits; following a
  new commit is a new adapter version (`creepjs-v2`), never an edit of `creepjs-v1`.
- **What stays out.** The loose hash, the fuzzy hash, the "trash" and lie lists as values, and the
  modules whose results are not in `creep` (headless, resistance beyond its privacy verdict, maths,
  DOMRect, SVG, window features and others) are not collected, except where a verdict on a `creep`
  section reads them.

## Earlier gap analysis

The note this page replaces (2026-12-02) mapped each section to an existing signal: lie detection
to `engine.lie-detection` (J8), the worker scope to `engine.context-consistency` (J7), navigator to
`env.navigator` (B1), `env.uach` (B2) and `env.device-apis` (B11), screen to `env.screen` (B4),
media to `media.video-codecs` (M1) and `audio.codecs` (A7), canvas to `render.canvas2d` (R1) and
`render.text-metrics` (R2), WebGL to `render.webgl-image` (R7) and `render.webgl-params` (R6), CSS
media to `css.media-queries` (C1), CSS fonts to `css.system-fonts` (C3), time zone to `env.intl` (B5),
audio to `audio.offline.variants` (A2), fonts to `render.fonts` (R4) and the `LowerEntropy` flags to
`env.privacy-traces` (B10). Those signals measure the same surfaces with Nunchi's own procedures; the
port records CreepJS's procedure in `engine.creepjs` instead, for the reasons above, and leaves
those signals as they are.
