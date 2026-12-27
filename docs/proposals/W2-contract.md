# Track W2 contract proposal: render, audio, media and network collectors

- Track: W2 (SDK render, audio and media collectors)
- Pull requests: nunchi-dev/nunchi#28 (audio, shared helpers, this proposal), #29 (render, stacked
  on #28), #30 (media and network, stacked on #28)
- Status: proposed, waiting for the main session (contract owner)
- Date: 2026-12-02
- Affects: `registryVersion`, `.github/workflows/ci.yml`; tracks W1, W3, W4, W5, W6, W9 (the
  evidence-bundle formats of item 2 moved into nunchi-dev/nunchi#44)

Resolved since the first version of this proposal:

- **Registry entries.** Under the rule of #8, each implementing pull request updates the entries of
  its own signals (`status`, `version`, `timeoutMs`, `params`, raw and blob documentation) and
  registers its category in `src/collectors/index.ts`: #28 for A1–A7, #29 for R1–R9, #30 for
  M1–M6. Item 1 lists what stays a proposal.
- **Blob references** are SHA-256 content addresses (#10). Raw records name their blobs
  `<name>Sha256`.
- **Blob API** is W1's `CollectContext.attachBlob({ mediaType, data }): Promise<string>`. Until
  W1's core is on `main`, W2's `_shared/blob.ts` looks the method up structurally and falls back to
  hashing locally; both go away when W2 rebases onto W1's core.
- **JavaScript values JSON cannot carry** use W9's tagged encoding (`docs/proposals/W9-contract.md`
  §1.2). W2's collectors use `_shared/jsvalue.ts` until W1's encoder lands in `core/probe.ts`
  (same `encodeJs` and `jsNumber`, nunchi-dev/nunchi#31).
- **Evidence-bundle formats** (item 2) are in W1's contract pull request nunchi-dev/nunchi#44:
  `application/vnd.nunchi.f32le` (bundle extension `.f32`), the rgba8 row order and per-channel
  PCM blobs.

## 1. Registry

What the implementing pull requests change, within the rule of #8:

| Signals           | Status                                   | Version                                 | Pull request |
| ----------------- | ---------------------------------------- | --------------------------------------- | ------------ |
| A1, A2, A4–A7     | `implemented` (A4 at T2, A5 at T4)       | A1 → 2 (W9: `pcmSha256`); others stay 1 | #28          |
| A2                | `implemented`                            | 2 (`panner-equalpower`)                 | #60          |
| A3 `audio.decode` | stays `research`, not in the default set | 1                                       | #28          |
| R1–R8             | `implemented`                            | R1, R4 → 2 (W9 library-shaped variants) | #29          |
| R9 `gpu-timing`   | stays `research` (interface only)        | 1                                       | #29          |
| M1, M2, M4, M5    | `implemented`                            | 1                                       | #30          |
| M3 `media.eme`    | `implemented` at T3 (`encrypted-media`)  | 1                                       | #30          |
| M6 `media.ice`    | `implemented`; pages opt in (see W4)     | 1                                       | #30, #44     |

Every `params` block equals the collector's `params` object (W1's registry test compares them).
Fields that hold a W9 jsvalue use the closest JSON type and say "jsvalue" in their description.

Still a proposal: **`registryVersion`**, one minor bump when the W1 and W2 entries are on `main`
(fields added; no implemented signal changes shape; #10 takes 0.3.0).

Dropped: a `jsvalue` raw-field type in `registry/signals.schema.json`, which is not on the main
session's list for #44; entries keep the closest JSON type and say "jsvalue" in the description.

## 2. Evidence-bundle specification (`docs/specs/evidence-bundle.md`, "Lossless formats")

Taken up as written below in nunchi-dev/nunchi#44; kept here for reference. Add one media type and
make two existing ones precise:

| Data                       | Media type                         | Notes                                                                                                                                          |
| -------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Float arrays (not samples) | `application/vnd.nunchi.f32le`     | float32 little-endian (FFT bins, analyser time-domain data); length in the raw record                                                          |
| Canvas pixels              | `application/vnd.nunchi.rgba8`     | add: rows in the order the API returned them: `getImageData` top row first, WebGL `readPixels` bottom row first (`rowOrder` in the raw record) |
| Audio samples              | `application/vnd.nunchi.pcm-f32le` | add: one blob per channel; the raw record lists them in channel order                                                                          |

Reason: FFT bins hold `-Infinity` (silence), so they cannot be JSON numbers, and they are not PCM.
Bundle extension for the new type: `.f32`. Pixels stay as returned so that W9's adapters hash
exactly what the libraries hash.

## 3. Side-effect checklist exceptions (plan §7.5)

The 3-engine side-effect tests fail on any console error or warning except these:

| Engine   | Console output                                       | Cause and status                                                                                                                                                                                                                                                                           |
| -------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Chromium | `No available adapters.`                             | WebGPU unavailable (headless, blocklisted GPU); requesting an adapter is the only test. Accept.                                                                                                                                                                                            |
| Firefox  | `WebGPU is disabled by blocklist.`                   | Same as above. Accept.                                                                                                                                                                                                                                                                     |
| Firefox  | `Failed to create WebGL context: …`                  | No usable GL driver (headless Linux, blocklisted GPU). render.webgl-params stops after the first failure; render.webgl-image asks once per collection and records the error on every variant (the signal succeeds). Accept.                                                                |
| Firefox  | `WebGL context was lost.`                            | Accepted by the main session (W1's `KNOWN_ENGINE_WARNINGS`): every WebGL context is released with `WEBGL_lose_context`, on every engine.                                                                                                                                                   |
| Chromium | `ScriptProcessorNode is deprecated`                  | audio.live.fft (T4 research only) must replicate the original graph. Accept for T4.                                                                                                                                                                                                        |
| Chromium | `GPU stall due to ReadPixels`                        | render.gpu-timing (R9, T4 research only) times `readPixels` after each stalled draw on purpose (DrawnApart). Accept for T4.                                                                                                                                                                |
| Firefox  | `Request for font "…" blocked at visibility level N` | Font probing under Firefox font-visibility protection: one warning per installed family it hides (Gill Sans at the standard level, more under ETP Strict or private browsing). Accept: the library lists must be probed in full, on every engine, for W9's adapters (review sdk-render-1). |

Avoided by design: Firefox's "An AudioContext was prevented from starting automatically" (and
Chromium's "The AudioContext was not allowed to start", printed on `resume()` or `start()`): no live
AudioContext exists before a user gesture, because audio.live.props is T2 with
`requires.userActivation` (plan §1.3, §7.3) and audio.live.fft is T4 with the same requirement;
`test/browser/audio/no-gesture.spec.ts` checks it with autoplay blocked. Gecko
`WEBGL_debug_renderer_info` deprecation (`debugRendererInfo: skipped`),
Chromium and WebKit `WEBGL_polygon_mode` (`skipped`), Chromium PlayReady `.recommendation`
key-system warnings (not probed), Chromium WebGPU `powerPreference` warnings on Windows (default
adapter only), Firefox `mathvariant` deprecation (Unicode math letters instead), Chromium "Failed to
parse video contentType" for Dolby Vision in `decodingInfo` (Dolby Vision stays in the silent
`canPlayType` and `isTypeSupported` lists).

Removed after review (sdk-render-2, 4, 5, 6): the optional cross-site canvas iframe. Brave and
Firefox key canvas noise on the top-level site, which a third-party frame shares with its embedder,
so the frame can never render differently and `crossSiteDiffers` could never be true; the probe
also cost a request and an iframe. Per-site noise shows only when the analysis compares one
browser's canvas hashes across top-level sites (W5); plan §4.4 R1 no longer lists the in-page
cross-site comparison (nunchi-dev/nunchi#51).

media.eme (M3) is T3 behind an `encrypted-media` consent with `sideEffects: [may_prompt]`
(review sdk-media-1): `requestMediaKeySystemAccess` itself raises browser UI in Brave (enable
Widevine, on every `com.widevine.alpha` request while Widevine is off) and in Firefox for Android
(allow DRM content, ClearKey included), and no engine check makes it safe at T1; plan §4.6 and
§7.3 now run it in phase t5 (nunchi-dev/nunchi#51). Each request may wait `params.promptWaitMs`
(25 s) for the visitor's answer within a 30 s run, as W1's other prompting T3 collectors allow
(review sdk-media-r2-1). An unanswered request is recorded as its key system's `TimeoutError` when
another request was answered. When none was, which is always so in Gecko, where only ClearKey is
asked, the run itself times out (`ok: false`, `timedOut: true`): an empty record would count as
collected, and the plan would not ask again for the signal's TTL (review sdk-media-r3-1).

## 4. CI browser job

Resolved by nunchi-dev/nunchi#9: main's `sdk-browser` job runs `pnpm --filter @nunchi/sdk
test:browser` in Chromium, Firefox and WebKit, and that command now includes W2's specs
(`test/browser/{audio,render,media,network}/`), which use W1's config, server and harness. W2's
temporary Playwright config and fixture server are gone; its fixtures live in
`test/browser/fixtures/w2/`.

## 5. Open items for other tracks

- **W1**: #9 is merged and W2's browser specs run on its harness. When the core runtime
  (nunchi-dev/nunchi#31) lands, W2 switches to its `attachBlob`, `fakeContext` and jsvalue
  encoder and deletes `_shared/sha256.ts` and the structural lookups. The runner starts every
  collector at once on one main thread, so a collector that waits on the event loop (a render, a
  decode, a media query) settles only after the main-thread work of the others: 3–8 s for the
  whole T1 set in a cold Firefox under CPU load (each WebGL context 0.7–1.5 s, fallback fonts for
  complex scripts, font probing 3–5 s), where W1's smoke run timed out A2. Such W2 collectors
  therefore allow `EVENT_LOOP_TIMEOUT_MS` (5 s) per run, a hang guard rather than a budget, and A2
  starts all its renders at once. The heavy render collectors start every heavy step in a task of
  its own (three WebGL contexts in the task that starts the run made it a 1.5 s block), at
  background priority where `scheduler.postTask` exists (Chromium, Firefox), so the page and the
  waiting collectors go first; they allow more for their own work: R1, R6 and R7 10 s, R4 15 s.
  A staged scheduler (plan §7.3) that ran heavy collectors apart from the waiting ones would let
  these timeouts shrink.
- **W3**: accept `application/vnd.nunchi.f32le` (item 2); per-channel PCM blobs.
- **W4**: the STUN address scheme. media.ice is half client, half server. W4's STUN endpoint is
  in place; main's registry test excludes signals with a server context from its
  implemented-equals-registered check. When the plan carries `probes.iceServers`
  (nunchi-dev/nunchi#44, derived from the page nonce), the SDK swaps in
  `createIceCollector({ iceServers })` for the page's media.ice (`withIceServers`); the default
  instance gathers host candidates only and sends nothing to a server. The collector stays out of
  the top-level `collectors` on purpose: with the plan's STUN and TURN servers it is the only one
  that connects to servers outside the page, and its srflx candidate can show an address that a
  VPN or proxy hides (plan §4.6). A page's CSP cannot allow or block that connection (`connect-src`
  does not apply to STUN and TURN, and no browser has the `webrtc` directive), so a page opts in by
  passing `networkCollectors`, and leaving them out is the only way to turn it off; its privacy
  notice has to cover the connection and the public address. Without it the plan's `iceServers`
  go unused. Session linking: match the server's STUN source address and port with the client's
  srflx candidate. media.ice hands the servers to `RTCPeerConnection` unchanged (a TURN 486 answer
  is expected; the collector records each `icecandidateerror` as `candidateErrors` with the server
  URL, `errorCode` and `errorText` only, never the event's local address or port, reviews
  sdk-media-4 and sdk-media-r2-2), keeps recording URLs only, and is registered and marked
  `implemented`. Its runner timeout leaves `EVENT_LOOP_TIMEOUT_MS` over the gather deadline,
  because collect() could start that late (review sdk-media-5). W1's runner now starts each limit
  as collect() is called and passes it as `CollectContext.deadline` (nunchi-dev/nunchi#59), so the
  headroom only covers a main thread that is blocked when gathering ends. To agree:
  W4's proposed `params { realm, credentialLifetimeSeconds, attributionWindowSeconds, relay }` for
  media.ice cannot share the entry's `params` block, which must equal the collector's own
  (`iceServers`, `gatherTimeoutMs`, `dataChannel`); the server settings need their own place.
- **W5**: derivations for these signals: `canvas-noise-v1` (R1, already in the registry),
  `font-detect-v1` (R4), `audio-cpu-class-v1` (A1, already in the registry), `audio-fft-mode-v1`
  (A5: most frequent bins hash over the runs), `sdp-normalize-v1` (M5). A1's derived `pcmSha256`
  now equals the raw field of the same name.
- **W6**: golden fixtures for the `goldenFixture` and `emulator` signals (canvas, fonts, WebGL,
  offline audio, voices, codecs, RTC capabilities) from the pinned swiftshader environment with
  `nunchi golden` once #17 lands; the fixtures live in `repro/fixtures/`.
- **W9**: fields per pull request. #28: A1 `pcmSha256` (version 2), A2 variant `thumbmark`, A4 (now
  T2, read only after a gesture), A6 `voices` (without `voicesChangedFired` and `waitedMs`: timing
  breaks the emulator class, review sdk-audio-1; no adapter reads them). #29: R1
  `fpjs-text`/`fpjs-geometry` on one canvas with `winding` and `reencodeStable`, `thumbmark` (3
  runs, `rgbaSha256`), `clientjs` (`pngSha256`); R4 probe sets `fpjs-52`, `thumbmark-90`, `clientjs`
  and `preferences.fpjs`; R6 in FingerprintJS's shape; R7 variant `thumbmark` and `contextType`
  (`webgl`, or `null` when the browser has the WebGL interface but created no context: the SDK then
  still reports the signal, with the error and null hashes on every variant, where W9's reference
  collector reports `skipped: unsupported`, because `supports()` creates no context; the ThumbmarkJS
  adapter must turn `contextType: null` into the library's own `{ webgl: 'unsupported' }`, review
  sdk-render-r3-1); R8 `isFallbackAdapter`, `features`, `limits`. #30: M5 `offers` with
  `datachannel-av`, built without ThumbmarkJS's `iceCandidatePoolSize: 1` (a positive pool starts
  ICE gathering in the constructor and announces mDNS names; the SDP is the same, review
  sdk-media-3), as W9-contract §2 now says too (#21).
- **audio.decode (A3)**: Playwright engines give partial evidence only (FFmpeg-based decoders in
  every engine here). Validation needs Safari on macOS (AudioToolbox) and Chrome or Edge on Windows
  (Media Foundation) before the status can move to `implemented`.
- **A2 version 2 (W6, W9)**: `panner-equalpower` replaces `panner-hrtf`. In Chromium an offline
  context with an HRTF panner can stall for good when its render starts before the HRTF database
  has begun loading, and the stalled context keeps the page from unloading (W1's leave test hung on
  the Linux CI runner; 5 of 12 cold Chromium runs under CPU load here). Golden fixtures and adapters
  that check A2's version read 2.
