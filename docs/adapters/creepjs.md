# CreepJS: gap analysis (fidelity A, deferred)

- Target considered: `abrahamjuliot/creepjs` at commit `10aa6724cd33a1015db1574211890518cd04f0cc`
  (2026-06-11; the project publishes no releases or tags, and the npm package `creepjs` is an
  unrelated fork).
- License: MIT, Copyright (c) 2021 abrahamjuliot.
- Status: deferred to a follow-up after M1 (decided by the main session on 2026-12-02); the id
  `creepjs-v1` is reserved. This note gives the scope for the backlog issue.

## What the "FP ID" is

`src/creep.ts` hashes a `creep` object with `hashify` (SHA-256 over `JSON.stringify`, hex). The
object has eleven sections:

| Section               | Depends on                                                                                                                                          |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `navigator`           | CreepJS navigator module (device and system parsing, `userAgentData` with version members removed); dropped when its lie detector flags `navigator` |
| `screen`              | width, height, pixel and colour depth, "hardened" against the worker-scope values; dropped under privacy resistance or lies                         |
| `workerScope`         | navigator, locale, time zone and WebGL values measured inside a dedicated/shared/service worker, with GPU-name compression and confidence           |
| `media`               | CreepJS media module output                                                                                                                         |
| `canvas2d`            | CreepJS's own four canvas images, text-metrics sum and emoji set, gated by lie flags                                                                |
| `canvasWebgl`         | CreepJS's WebGL images, pixels, parameters, extensions and compressed GPU name, with Brave-specific branches                                        |
| `cssMedia`            | media features from CSS rules plus a `screenQuery` hardened against the worker                                                                      |
| `css`                 | system fonts from computed styles                                                                                                                   |
| `timezone`            | a measured location, hardened against the worker                                                                                                    |
| `offlineAudioContext` | CreepJS's audio module (several values and noise checks)                                                                                            |
| `fonts`               | `FontFace` load results                                                                                                                             |

Every section also depends on CreepJS's lie detection (prototype and getter tampering checks) and
on `LowerEntropy` flags that its Brave and resistance detectors set.

## SDK collection it needs (backlog)

| CreepJS section                     | What the SDK must record, following CreepJS's own procedure                                                                  | Nunchi signals                                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| lie detection (gates every section) | the prototype, getter and `toString` checks of `src/lies` per API                                                            | `engine.lie-detection` (J8)                                                  |
| `workerScope`                       | navigator, locale, time zone, `userAgentData` and OffscreenCanvas WebGL strings inside dedicated, shared and service workers | `engine.context-consistency` (J7)                                            |
| `navigator`                         | the module's fields, including `bluetoothAvailability` and the device and system strings it parses                           | `env.navigator` (B1), `env.uach` (B2), `env.device-apis` (B11)               |
| `screen`                            | width, height, pixel and colour depth                                                                                        | `env.screen` (B4)                                                            |
| `media`                             | the media module's MIME-type and capability probes                                                                           | `media.video-codecs` (M1), `audio.codecs` (A7)                               |
| `canvas2d`                          | its four images (data URL, paint, text, emoji), the text-metrics sum and emoji set                                           | `render.canvas2d` (R1), `render.text-metrics` (R2), new `creepjs-*` variants |
| `canvasWebgl`                       | its WebGL images and pixel reads, parameters and extensions                                                                  | `render.webgl-image` (R7), `render.webgl-params` (R6)                        |
| `cssMedia`                          | media features read through CSS rules, and the `screenQuery`                                                                 | `css.media-queries` (C1)                                                     |
| `css`                               | system fonts from computed styles                                                                                            | `css.system-fonts` (C3)                                                      |
| `timezone`                          | the measured location                                                                                                        | `env.intl` (B5)                                                              |
| `offlineAudioContext`               | its audio graph's values and noise checks                                                                                    | `audio.offline.variants` (A2), new `creepjs` variant                         |
| `fonts`                             | `FontFace` load results for its font list                                                                                    | `render.fonts` (R4), new `creepjs` probe set                                 |
| `LowerEntropy` flags                | its Brave and resistance detection                                                                                           | `env.privacy-traces` (B10)                                                   |

## What exact reproduction needs

1. SDK collection that mirrors CreepJS's procedures for all eleven sections, including worker
   scopes and the lie-detection traps: in practice a port of most of CreepJS's collection code
   into tracks W1 and W2 (`engine.context-consistency`, `engine.lie-detection` and new variants
   of the render, audio, CSS and font signals).
2. A Python port of its post-processing (GPU-name compression, hardening, section assembly).
3. Golden vectors from the pinned commit, as for the other fidelity-A adapters.

That is larger than the three other libraries together and changes W1/W2 scope, so the main
session scheduled it as a follow-up after M1 instead of blocking the adapter layer on it
(W9-contract.md §7).

## Possible first step

Section hashes whose inputs Nunchi already plans to collect (for example `css` system fonts or
`cssMedia` without `screenQuery`) could be reproduced first, but they are not the FP ID, and
presenting them next to real FP IDs could mislead. The demo's "one screen of service
fingerprints" therefore shows FingerprintJS, ThumbmarkJS, ClientJS and the network fingerprints.
