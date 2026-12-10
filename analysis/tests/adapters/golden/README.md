# Golden vectors for the fidelity-A adapters

Each directory under [`../fixtures/golden/`](../fixtures/golden) is one page load in a pinned
browser, recorded by [`generate.py`](generate.py):

| File | Content |
| --- | --- |
| `payload.json` | raw signals in collect-payload form, in the shapes of [W9-contract.md](../../../../docs/proposals/W9-contract.md), recorded by the reference collector [`collect.js`](collect.js) |
| `blobs/<sha256>.<ext>` | canvas PNGs (`.png`), RGBA readbacks (`.bin`) and float32 PCM (`.f32`) named by content hash |
| `expected.json` | what FingerprintJS 5.3.0, ThumbmarkJS 1.13.0 and ClientJS 0.2.1 returned in the same page |
| `meta.json` | browser and library versions, SRI integrity of the tarballs, image, launch and context options |

The tests ([`test_adapters_golden.py`](../test_adapters_golden.py)) require every adapter to
reproduce `expected.json` from `payload.json` and the blobs, bit for bit.

## Environment

| Item | Value |
| --- | --- |
| Image | `mcr.microsoft.com/playwright/python:v1.65.3-noble` (`sha256:480ed4660a817474a498c4d4f8cd58871a6d4354e57aa048d8ed53c3f2cc17f6`), Ubuntu 24.04 |
| Driver | Python Playwright 1.65.3 |
| Browsers | Chromium 159.0.8154.6 (SwiftShader WebGL), Firefox 159.0 (no WebGL in the container), WebKit 27.2 |
| Page | `https://lab.nunchi.test/`, served from memory; every other request aborted |
| Context | `en-US`, `UTC`, viewport 1280×720, screen 1920×1080, device scale factor 1, light scheme |
| Libraries | npm tarballs fetched by `generate.py` and checked against their SRI hashes |

The container makes the fixtures independent of the developer's machine (fonts, GPU, screen,
locale); the values describe the lab image only (`"origin": "lab"`), no real visitor.

## Regenerating

From the repository root, as one command:

```sh
docker run --rm --ipc=host --cpuset-cpus=0-3 -v "$PWD:/work" -w /work \
  mcr.microsoft.com/playwright/python:v1.65.3-noble \
  bash -c 'pip install -q --break-system-packages playwright==1.65.3 && python analysis/tests/adapters/golden/generate.py'
```

Add `--engines chromium` to regenerate one engine. Bumping a pinned library or browser can change
the outputs; regenerate, rerun the tests, and record the new versions here.

## Reproducibility observed

Two consecutive runs gave identical library outputs and blobs in Chromium and WebKit. Firefox adds
session-seeded noise to canvas readbacks, so its canvas PNGs and the ClientJS value change between
browser sessions while staying consistent within one page; FingerprintJS and ThumbmarkJS skip or
drop canvas on Firefox, so their Firefox values were stable. SDP offers differ in session ids and
ICE credentials on every run; no adapter reads those lines.

W6's pinned browser image will replace this generator for regular regeneration (plan §6.7).

## Changes after generation

On 2026-12-03 the payloads were updated without re-running the browsers (Docker was unavailable),
to match what `collect.js` now writes; no browser value changed:

- the six W9-contract shapes carry their registry version 2 (`env.navigator`, `env.uach`,
  `env.screen`, `render.canvas2d`, `render.fonts`, `audio.offline.compressor`), which the
  adapters check (`RAW_VERSIONS`); they were all labelled 1 before;
- `audio.speech-voices` lost `voicesChangedFired` and `waitedMs`, which W2's SDK no longer records
  (A6 is `repro: emulator`, and wall-clock values break bit-for-bit regeneration).

`collect.js` also stopped passing `iceCandidatePoolSize: 1` and applying the SDP offer, as W2's
SDK does, so that no ICE gathering starts; the offer's `m=`, `a=rtpmap`, `a=fmtp`, `a=rtcp-fb` and
`a=extmap` lines, the only ones the adapters read, do not depend on either. The next regeneration
replaces these edits with a full run.

Later the same day, after review sdk-render-r3-1, `render.webgl-image` gained `contextType` as
W2's SDK writes it: `"webgl"` was added to the Chromium and WebKit records, whose images were
drawn with that context. The Firefox record was still the `unsupported` skip the collector wrote
when the container gave no context; `collect.js` now writes the SDK's record there
(`contextType: null`, each run with the error and no image), which the Firefox regeneration below
recorded. The tests check that this record and the SDK's own (below) both give the Firefox
thumbmark.

After W2's nunchi-dev/nunchi#60, `audio.offline.variants` is labelled version 2 in the three
payloads and in `collect.js`. Version 2 replaced the `panner-hrtf` variant with
`panner-equalpower`; this harness renders only the `thumbmark` graph (an oscillator and a
compressor, no panner), which is the same in both versions, so no recorded value changed.

The Firefox vector was then regenerated with the current `collect.js` (`--engines firefox`, the
same image and browser), so it has none of the edits above. It records `render.webgl-image` as
W2's SDK does in a browser that has the WebGL interface and creates no context, where the
collector used to write an `unsupported` skip, and A2 as version 2 with the values of the first
run. FingerprintJS and ThumbmarkJS returned the same values as in the first run; ClientJS's value
changed with Firefox's canvas noise (above), and so did the canvas blobs. The Chromium and WebKit
payloads keep the edits until their next regeneration.

On 2026-12-10 all three vectors were regenerated with the same image and browsers, so none of the
edits above remain. `env.navigator` records its string fields exactly as read, as W1's collector
does (nunchi-dev/nunchi#33): an absent property is `{"$js": "undefined"}`, and Chromium's
`doNotTrack` a real `null`. Besides that, only SDP session ids, timings and Firefox's canvas
noise (with ClientJS's value there) changed; every other library value is the same.

## SDK fixture

`fixtures/sdk/env.navigator.v1.json` is what the SDK's own `env.navigator` collector writes under
version 1 (plugin names instead of objects), for the raw-version tests. `capture_sdk.mjs` runs the
real collector, built from `main`, over a navigator stub with the golden Chromium values and the
five PDF plugins Chrome lists (`pnpm --filter @nunchi/sdk build`, then
`node analysis/tests/adapters/golden/capture_sdk.mjs`).

`fixtures/sdk/render.webgl-params.no-context.json` and `render.webgl-image.no-context.json` are
what W2's collectors write in a browser that has the WebGL interface but creates no context
(`contextType: null`). `capture_sdk_webgl.mjs` runs the real collectors over a stub whose canvas
gives no context. They were recorded from W2's branch (nunchi-dev/nunchi#29 at 5a9b736) and
again from `main` after #29 was merged (ad46c96), which wrote the same records: run
`pnpm --filter @nunchi/sdk build`, then
`node analysis/tests/adapters/golden/capture_sdk_webgl.mjs packages/sdk/dist <commit>`.
