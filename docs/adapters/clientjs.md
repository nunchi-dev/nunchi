# ClientJS 0.2.1 (`clientjs-v1`, fidelity A)

- Target: `new ClientJS().getFingerprint()` of `clientjs@0.2.1` (npm; SRI
  `sha512-HN7yzgq8xMDjkNpSnpH3foMxaX5q9CUMcLAIsNwNnbJnuEhR8CDRxm22mEo+uQdiOUkCl5ZjdoN9lGBbL4jutQ==`),
  browser build `dist/client.base.min.js`.
- License: Apache-2.0. The bundle includes `fontdetect.js` (Lalit Patel, Apache-2.0),
  `murmurhash-js` (Gary Court, MIT) and UAParser.js 0.7.30 (Faisal Salman, MIT).
- Code: [`clientjs.py`](../../analysis/src/nunchi_analysis/adapters/clientjs.py).
- Verified: bit-for-bit fingerprint and all eleven parts in Chromium 159, Firefox 159 and
  WebKit 27.2.

## Algorithm

The fingerprint is `murmurhash3_32_gc(key, 256)` over

```text
userAgent|screenPrint|plugins|fonts|localStorage|sessionStorage|timeZone|language|systemLanguage|cookies|canvasPrint
```

`murmurhash3_32_gc` keeps only the low byte of each UTF-16 code unit (it was written for ASCII),
so non-Latin-1 text collides by design; the adapter reproduces that.

| Part                                    | Raw input              | Notes                                                                                                                |
| --------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `userAgent`                             | B1 `userAgent`         | `''` when falsy (the SDK's `null`); over 255 UTF-16 code units: JavaScript `trim`, then cut to 255                   |
| `screenPrint`                           | B4                     | `Current Resolution: WxH, Available Resolution: WxH, Color Depth: N, Device XDPI: undefined, Device YDPI: undefined` |
| `plugins`                               | B1                     | names joined by `, `                                                                                                 |
| `fonts`                                 | R4 `clientjs`          | 245 names probed in the page body; every detected font gets a trailing `, ` except the last list entry (`Wingdings`) |
| `localStorage`, `sessionStorage`        | B7                     | `true` also when access throws                                                                                       |
| `timeZone`                              | B5 `timezoneOffsetNow` | `+09`, `-05`, and the library's quirk for half-hour zones (`+.5` for UTC+05:30, `-.5` for UTC-03:30)                 |
| `language`, `systemLanguage`, `cookies` | B1                     |                                                                                                                      |
| `canvasPrint`                           | R1 `clientjs`          | data URL rebuilt from the PNG bytes                                                                                  |

## Limitations

- **Page-dependent fonts.** ClientJS measures spans in the host page's own body, so page CSS can
  change the result; the SDK must measure in the same document (see W9-contract, `render.fonts`).
- **Canvas noise.** Firefox adds session-seeded noise to canvas readback: ClientJS values in
  Firefox differ between browser sessions (observed between two golden runs), while raw evidence
  and library agree within one session.
- **Absent user agent.** UAParser reads `''` for a falsy `navigator.userAgent`, and the SDK
  writes `null` when the property is absent. The SDK also writes `null` for a non-string value
  or a getter that throws, where the library would read `String(value)` or fail; the adapter
  cannot tell these apart and reads `''` (rare tampering).
- **Current offset.** `timeZone` uses the offset at collection time, so it changes with daylight
  saving time; that is the library's behaviour.
