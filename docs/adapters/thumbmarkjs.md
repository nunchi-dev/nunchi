# ThumbmarkJS 1.13.0 (`thumbmarkjs-v1`, fidelity A)

- Target: the client-side `thumbmark` of `@thumbmarkjs/thumbmarkjs@1.13.0` with default options
  and no API key (npm, 2026-11; SRI
  `sha512-gToD1GTg/dIvWN+It9HUBfZF70Wm43r3Uyt0kjcK80NZ4CpgR7d5Ige/SPnhNlIIMJVaE0tXNv4atpdvm5KYmg==`).
- License: MIT, Copyright (c) 2024 Ilkka.
- Not reproduced: the paid API's `visitorId` (server-side state, fidelity D).
- Code: [`thumbmark.py`](../../analysis/src/nunchi_analysis/adapters/thumbmark.py).
- Verified: bit-for-bit `thumbmark` and the full `stableStringify(components)` in Chromium 159,
  Firefox 159 and WebKit 27.2.

## Algorithm

`thumbmark = hash(stableStringify(components))`:

- `stableStringify` is fast-json-stable-stringify: keys sorted, `'' + number`, `undefined` members
  dropped, a typed array written as the object of its index keys (it is not `Array.isArray`). An
  error object has no reproducible form (its enumerable properties differ by engine), so the
  port refuses one and the component that holds it is a `malformed` gap;
- `hash` is MurmurHash3 x86 128-bit over UTF-8, printed as the little-endian bytes of the four
  32-bit state words;
- components are filtered by the default stabilization presets `private` and `iframe` plus
  `always`, keyed by the browser parsed from the user agent (`navigator.brave` wins). With the
  defaults: `permissions` is always removed; Firefox loses `canvas`, `fonts` and `speech`;
  Safari loses `canvas` (17+), `audio`, `system.applePayVersion` and `system.cookieEnabled`; Brave
  loses `canvas`, `speech`, `audio.sampleHash`, `hardware.deviceMemory`,
  `system.hardwareConcurrency` and `plugins`.

## Components and their raw inputs

| Component  | Raw input                        | Notes                                                                                                                                                   |
| ---------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `audio`    | A2 `thumbmark`                   | sine 1000 Hz graph, sum of `                                                                                                                            | sample | `over all 5000 samples,`maxChannelCount`, `channelCountMode` |
| `canvas`   | R1 `thumbmark` × 3 runs          | per-byte majority of the three RGBA readbacks, hashed as `Uint8ClampedArray#toString()`                                                                 |
| `fonts`    | R4 `thumbmark-90`                | `measureText` widths that differ from all three base fonts                                                                                              |
| `hardware` | R6 strings, J1 `nanSignByte`, B3 | `videocard` adds unmasked strings only when vendor or renderer is empty                                                                                 |
| `locales`  | B1 `language`, B5 `timeZone`     |                                                                                                                                                         |
| `math`     | J1 `thumbmark.*`                 | 8 values computed by the browser                                                                                                                        |
| `plugins`  | B1                               | `name\|filename\|description` per plugin; a `null` entry makes the library throw, which it keeps as `{"timeout": "true"}`                               |
| `screen`   | B3, B4, C1                       | media matches in the library's order; `resolution` only for touch-capable mobile user agents                                                            |
| `system`   | B1, B3, B12, B9                  | browser parsed from the UA with the library's 14 patterns                                                                                               |
| `webgl`    | R7 `thumbmark`                   | one run (three on Samsung Internet), hashed like `canvas`                                                                                               |
| `webrtc`   | M5 `datachannel-av`              | codec descriptions and RTP header extensions parsed from the SDP offer; `candidateType` is the library's constant `host` (it gathers no ICE candidates) |
| `speech`   | A6                               | voice signatures, sorted                                                                                                                                |

## Limitations

- **Timeouts.** A component slower than 5 s becomes `{"timeout": "true"}` in the library. The SDK
  records the failure and the adapter reports a gap.
- **Stabilization first.** The adapter detects the browser and applies the stabilization rules
  before it runs the components: components and leaves the library drops for that browser
  (Firefox canvas, fonts and speech; Safari audio, canvas from 17, `applePayVersion` and
  `cookieEnabled`; Brave's list) are not read, so a gap in their inputs does not hide the value.
- **Voices load asynchronously.** The library waits up to 800 ms for `voiceschanged`; an SDK that
  waited longer or shorter can see a different voice list.
- **Session-seeded canvas noise.** Firefox (and Brave, Safari with AFP) add canvas noise; the
  stabilization presets drop `canvas` there, as the library does.
- **SDP descriptors are patterns.** `getWebRTC` puts each descriptor of an `m=` line into
  `new RegExp(...)`. Browsers write payload-type numbers there; a descriptor with regular-expression
  syntax would match by JavaScript's rules or throw with the engine's own message, so the adapter
  reports `media.sdp` as `malformed` instead.
