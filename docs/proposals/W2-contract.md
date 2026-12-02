# Track W2 contract proposal: render, audio, media and network collectors

- Track: W2 (SDK render, audio and media collectors), branch `track/w2-sdk-render-audio-media`
- Status: proposed, waiting for the main session (contract owner)
- Date: 2026-12-02
- Affects: `registry/signals.yaml`, `docs/specs/evidence-bundle.md`, `docs/specs/collect-payload.md`,
  `.github/workflows/ci.yml`, `.gitignore`; tracks W1, W3, W5, W6, W9 (details per item)

W2's collectors are written against the current registry (ids, tier, stability, cost, contexts and
version all match). They stay out of the top-level `collectors` list until item 1 lands, because
`test/registry.test.ts` requires `status: implemented` for every listed collector. Until then they
are exported as `renderCollectors`, `audioCollectors`, `mediaCollectors` and `networkCollectors`, and
the `registry.test.ts` file of each category under `test/collectors/` checks their metadata except
`status`. Once the entries land, adding the four arrays to `src/collectors/index.ts` is one import
and one spread line each.

Status of the items (2026-12-02): item 3's ref convention is adopted by #10 (SHA-256 blob refs).
If #8 lands (tracks update the entries of the signals they implement), W2 applies item 1 itself in
its implementing pull requests, together with the category spreads, instead of a contract pull
request.

## 1. Registry entries (`registry/signals.yaml`)

Bump `registryVersion` by one minor version (0.3.0 is taken by #10; new fields only, and no signal
changes an existing raw shape, since none was implemented before). Every entry keeps `version: 1`.
Field types that the schema cannot express (nested arrays) use `object` with the shape in the
description.

Statuses: everything below becomes `implemented` except `audio.decode` (stays `research` until the
decoder hypothesis is validated on platform decoders, see item 6) and `render.gpu-timing`
(stays `research`, interface only). `audio.live.fft` becomes `implemented`: it is fully
implemented and the T4 tier already confines it to research mode.

Replace the W2 entries with the following (unchanged keys are repeated so that each block is the
complete entry).

```yaml
- id: render.canvas2d
  catalogRef: R1
  title: Canvas 2D rendering variants
  version: 1
  status: implemented
  tier: T1
  category: render
  stability: S
  repro: raw
  goldenFixture: true
  cost: medium
  contexts: [window, worker]
  repeat: 2
  timeoutMs: 3000
  params:
    scenes: canvas-scenes-v1 # packages/sdk/src/collectors/render/canvasScenes.ts
    variants:
      [
        fpjs-text,
        fpjs-geometry,
        emoji,
        hangul-cjk,
        complex-scripts,
        gradients-blend,
        known-answer,
        winding,
      ]
    knownAnswer:
      size: [40, 20]
      background: [255, 0, 0, 255]
      rects: [[10, 5, 20, 10, [0, 0, 255, 255]], [0, 0, 5, 5, [0, 128, 0, 255]]]
    crossSiteProbe: { optional: true, timeoutMs: 3000 }
  raw:
    - {
        name: variants,
        type: "object[]",
        description: "Image scenes: name, width, height, pngSha256, rgbaSha256, error ({name, message} or null); last entry {name: winding, winding (isPointInPath even-odd), error}",
      }
    - {
        name: knownAnswerDeviation,
        type: integer,
        nullable: true,
        description: Pixels of the known-answer scene that differ from the exact expected pattern,
      }
    - {
        name: crossSiteDiffers,
        type: boolean,
        nullable: true,
        description: "Same scenes rendered in a different eTLD+1 iframe differ (site-seeded noise); null when the probe is not configured or did not answer",
      }
    - {
        name: crossSiteVariants,
        type: "object[]",
        nullable: true,
        description: "Hashes reported by the cross-site frame: name, pngSha256, rgbaSha256",
      }
  blobs:
    - {
        name: png,
        mediaType: image/png,
        perVariant: true,
        description: toDataURL('image/png') bytes (convertToBlob in workers),
      }
    - {
        name: rgba,
        mediaType: application/vnd.nunchi.rgba8,
        perVariant: true,
        description: "getImageData RGBA8, row-major, top row first",
      }
  derived:
    - { name: variantHashes, algo: sha256-v1 }
    - {
        name: noiseVerdict,
        algo: canvas-noise-v1,
        description: "none | per-call | per-site | unknown",
      }
  sideEffects: [network_probe]
  defenses: [brave-farbling, firefox-fpp-canvas-noise, safari-afp-noise]
  refs: ["plan §4.4 R1", "research/canvas-imc25.md", "FingerprintJS src/sources/canvas.ts (MIT)"]
  notes: >-
    fpjs-text and fpjs-geometry reproduce FingerprintJS images 1 and 2 exactly (Akamai collects the
    same images). The cross-site probe loads an operator-hosted page (installCanvasProbe) in a
    hidden iframe only when configured; that is the network_probe. CI golden fixtures render in the
    swiftshader reference environment (repro/envs).

- id: render.text-metrics
  catalogRef: R2
  title: TextMetrics (measureText)
  version: 1
  status: implemented
  tier: T1
  category: render
  stability: S
  repro: emulator
  cost: cheap
  contexts: [window, worker]
  timeoutMs: 1000
  params:
    fonts:
      [
        "16px serif",
        "16px sans-serif",
        "16px monospace",
        "16px cursive",
        "16px fantasy",
        "16px system-ui",
        "16px math",
        "16px emoji",
      ]
    texts: text-metrics-texts-v1 # Latin pangram, FPJS probe string, Hangul, Han and kana, Arabic, Devanagari, emoji
    resetFont: "10px sans-serif"
  raw:
    - { name: fonts, type: "string[]" }
    - {
        name: appliedFonts,
        type: "string[]",
        description: "context.font read back after each assignment; an engine that rejects a font string keeps resetFont",
      }
    - { name: texts, type: "string[]" }
    - { name: fields, type: "string[]", description: TextMetrics attribute names in column order }
    - {
        name: values,
        type: object,
        description: "values[font][text][field]: number or null (attribute missing)",
      }

- id: render.domrect-svg
  catalogRef: R3
  title: DOMRect, ClientRects and SVG text metrics
  version: 1
  status: implemented
  tier: T1
  category: render
  stability: S
  repro: emulator
  cost: cheap
  contexts: [window]
  timeoutMs: 1000
  params:
    markup: domrect-markup-v1 # packages/sdk/src/collectors/render/domRect.ts
    extentChars: [0, 4, 12, 18, 19, 21]
  raw:
    - {
        name: transformed,
        type: object,
        description: "bounding and clientRects of a rotated, scaled, skewed box",
      }
    - {
        name: inlineClientRects,
        type: object,
        description: One rect per line fragment of wrapping inline text,
      }
    - {
        name: range,
        type: object,
        description: "Range over the same text: bounding and clientRects",
      }
    - { name: subpixel, type: "number[]", description: Rect of a box with fractional geometry }
    - { name: emoji, type: object, description: "[width, height] per emoji" }
    - {
        name: svg,
        type: object,
        description: "textBBox, computedTextLength, subStringLength, numberOfChars, extentOfChar[], pathLength, pointAtLength, rectBBox, rectBounding, textBounding",
      }
  notes: "Rects are [x, y, width, height] in CSS px relative to an isolated measuring area (closed shadow root, all: initial)."

- id: render.fonts
  catalogRef: R4
  title: Installed font detection and font preferences
  version: 1
  status: implemented
  tier: T1
  category: render
  stability: S
  repro: emulator
  cost: medium
  contexts: [window]
  timeoutMs: 8000
  params:
    testString: mmMwWLliI0O&1
    textSize: 48px
    baseFonts: [monospace, sans-serif, serif]
    lists: [fpjs, korean, windows, officeAdobe, macos, linux, android, developer] # font-lists-v1, fontLists.ts
    chunk: 8
    geckoHidden: ["Gill Sans"]
    preferenceText: mmMwWLliI0fiflO&1
    preferences: [default, apple, serif, sans, mono, min, system]
  raw:
    - { name: testString, type: string }
    - { name: textSize, type: string }
    - { name: baseFonts, type: "string[]" }
    - { name: base, type: object, description: "[offsetWidth, offsetHeight] per base family" }
    - { name: families, type: "string[]", description: Probed candidate families in order }
    - {
        name: skippedFamilies,
        type: "string[]",
        description: Candidates not requested in this engine (Gecko hidden fonts),
      }
    - {
        name: sizes,
        type: object,
        description: "Per family: [wMono, hMono, wSans, hSans, wSerif, hSerif]",
      }
    - {
        name: preferences,
        type: object,
        description: "getBoundingClientRect().width per preset (FP Pro fontPreferences)",
      }
  derived:
    - {
        name: detectedFonts,
        algo: font-detect-v1,
        description: A family is present when any base size differs,
      }
  defenses: [firefox-118-font-allowlist, safari-font-restrictions]
  refs: ["plan §4.4 R4", "FingerprintJS src/sources/fonts.ts (MIT)"]
  notes: >-
    Same method as FingerprintJS over 341 candidates (FPJS 52 first). Measured in chunks with a
    yield in between, so no long task. Cold-start Firefox needs 3–4 s; schedule it in an idle phase.

- id: render.mathml
  catalogRef: R5
  title: MathML rendering geometry
  version: 1
  status: implemented
  tier: T1
  category: render
  stability: S
  repro: emulator
  cost: cheap
  contexts: [window]
  timeoutMs: 1000
  params:
    expressions: [fraction, radical, integral, sum, fences, matrix, alphanumerics] # mathml-expressions-v1
    fontSize: 20px
  raw:
    - { name: mathElementDefined, type: boolean }
    - {
        name: expressions,
        type: object,
        description: "[width, height] of each <math display=block>",
      }

- id: render.webgl-params
  catalogRef: R6
  title: WebGL parameters, extensions, precisions and renderer strings
  version: 1
  status: implemented
  tier: T1
  category: render
  stability: S
  repro: raw
  goldenFixture: true
  cost: cheap
  contexts: [window, worker]
  timeoutMs: 3000
  params:
    parameters: webgl-parameters-v1 # WEBGL1_PARAMETERS, WEBGL2_PARAMETERS, EXTENSION_PARAMETERS in webgl.ts
    avoidedExtensions: { gecko: [WEBGL_debug_renderer_info], other: [WEBGL_polygon_mode] }
  raw:
    - {
        name: webgl,
        type: object,
        nullable: true,
        description: "contextAttributes, parameters, unmaskedVendor, unmaskedRenderer, debugRendererInfoQueried, extensions, extensionConstants, extensionParameters, shaderPrecisions, constantNames",
      }
    - { name: webgl2, type: object, nullable: true, description: Same shape for a WebGL 2 context }
    - {
        name: majorPerformanceCaveat,
        type: boolean,
        nullable: true,
        description: A failIfMajorPerformanceCaveat context could not be created (software rendering),
      }
  sideEffects: [must_release_gpu]
  defenses: [brave-1.93-webgl-generic-renderer, firefox-webgl-renderer-sanitized]

- id: render.webgl-image
  catalogRef: R7
  title: WebGL rendered scene
  version: 1
  status: implemented
  tier: T1
  category: render
  stability: S
  repro: raw
  goldenFixture: true
  cost: medium
  contexts: [window, worker]
  repeat: 2
  timeoutMs: 2000
  params:
    scene: webgl-scene-v1 # shaders and vertices in webglImage.ts
    size: [128, 64]
    contextAttributes: { preserveDrawingBuffer: true }
  raw:
    - { name: width, type: integer }
    - { name: height, type: integer }
    - { name: pngSha256, type: string }
    - { name: rgbaSha256, type: string }
    - { name: antialias, type: boolean, nullable: true }
  blobs:
    - { name: png, mediaType: image/png }
    - {
        name: rgba,
        mediaType: application/vnd.nunchi.rgba8,
        description: "readPixels RGBA8 flipped to top row first",
      }
  sideEffects: [must_release_gpu]
  defenses: [safari-afp-noise]

- id: render.webgpu
  catalogRef: R8
  title: WebGPU adapter info, features and limits
  version: 1
  status: implemented
  tier: T1
  category: render
  stability: S
  repro: raw
  cost: medium
  contexts: [window, worker]
  requires: { secureContext: true }
  timeoutMs: 3000
  params:
    limits: webgpu-limits-v1 # spec limits in order, engine extras appended
    adapterRequests: [default, low-power, high-performance] # power preferences skipped on Windows
    compute: { shader: webgpu-compute-v1, inputs: [10000, 10.5, 3, 0.3, 2, 0.7, 1.0000001, 0.1] }
  raw:
    - { name: preferredCanvasFormat, type: string, nullable: true }
    - { name: wgslLanguageFeatures, type: "string[]", nullable: true }
    - { name: powerPreferenceProbed, type: boolean }
    - {
        name: adapters,
        type: "object[]",
        description: "request, info (vendor, architecture, device, description, subgroupMinSize, subgroupMaxSize, isFallbackAdapter), features, limits, error",
      }
    - {
        name: computeBits,
        type: "integer[]",
        nullable: true,
        description: Float32 bit patterns (uint32) of the 16 compute outputs,
      }
    - { name: computeError, type: object, nullable: true }
  sideEffects: [must_release_gpu]
  defenses: [brave-1.93-webgpu-adapter-empty]

- id: render.gpu-timing
  # unchanged except:
  notes: Interface only (packages/sdk/src/collectors/render/gpuTiming.ts); collector deferred to P5.

- id: audio.offline.compressor
  # unchanged except:
  status: implemented
  timeoutMs: 2000
  raw:
    - {
        name: sumAbs,
        type: number,
        nullable: true,
        description: Sum of absolute sample values over sumRange; null when not finite,
      }
    - { name: sampleRate, type: integer, unit: Hz }
    - { name: length, type: integer, unit: frames }
    - {
        name: compressorReduction,
        type: number,
        unit: dB,
        nullable: true,
        description: DynamicsCompressorNode.reduction after rendering,
      }

- id: audio.offline.variants
  catalogRef: A2
  title: OfflineAudioContext node-graph variants
  version: 1
  status: implemented
  tier: T1
  category: audio
  stability: S
  repro: raw
  goldenFixture: true
  cost: medium
  contexts: [window]
  repeat: 2
  timeoutMs: 3000
  params:
    context: { length: 5000, sampleRate: 44100 }
    variants:
      [
        osc-sawtooth,
        osc-square,
        osc-custom,
        biquad-lowpass,
        biquad-peaking,
        waveshaper-4x,
        convolver,
        panner-hrtf,
        iir,
        param-automation,
        compressor-analyser,
      ]
    graphs: audio-variants-v1 # offlineVariants.ts
    suspendFrame: 4096
  raw:
    - {
        name: variants,
        type: "object[]",
        description: "name, error, sampleRate, length, channels [{pcmSha256, sumAbs, sum, uniqueSamples, nonFinite}], extra (compressor-analyser: readAt, fftSize, frequencyBinCount, frequencySha256, frequencyFiniteSum, frequencyNonFinite, timeDomainSha256, timeDomainSum, byteFrequencySum, compressorReduction)",
      }
    - {
        name: nodeDefaults,
        type: object,
        nullable: true,
        description: "Engine defaults of node attributes and AudioParam [default, min, max] ranges",
      }
  blobs:
    - {
        name: pcm,
        mediaType: application/vnd.nunchi.pcm-f32le,
        perVariant: true,
        description: One blob per rendered channel,
      }
    - {
        name: analyser,
        mediaType: application/vnd.nunchi.f32le,
        description: getFloatFrequencyData and getFloatTimeDomainData of compressor-analyser,
      }
  defenses: [firefox-118-webaudio-constant, safari-afp-noise, brave-farbling]

- id: audio.decode
  # stays status: research; add:
  timeoutMs: 3000
  params:
    clips: [mp3, aac, opus, vorbis, flac, wav] # synthetic, sha256-pinned in decodeClips.ts
  raw:
    - {
        name: clips,
        type: "object[]",
        description: "name, error, sampleRate, length, channels [{pcmSha256, sumAbs, sum, uniqueSamples, nonFinite}]",
      }
  blobs:
    - { name: pcm, mediaType: application/vnd.nunchi.pcm-f32le, perVariant: true }

- id: audio.live.props
  # unchanged except:
  status: implemented
  timeoutMs: 1000
  raw: # sampleRate, baseLatency, maxChannelCount and initialState become nullable (absent attribute)
    - { name: sampleRate, type: integer, unit: Hz, nullable: true }
    - { name: baseLatency, type: number, unit: s, nullable: true }
    - { name: outputLatency, type: number, unit: s, nullable: true }
    - { name: maxChannelCount, type: integer, nullable: true }
    - { name: initialState, type: string, nullable: true }
    - { name: sinkIdSupported, type: boolean }

- id: audio.live.fft
  catalogRef: A5
  title: Live AudioContext FFT (AliExpress replica, research only)
  version: 1
  status: implemented
  tier: T4
  category: audio
  stability: S
  repro: statistical
  cost: medium
  contexts: [window]
  requires: { userActivation: true }
  repeat: 3
  timeoutMs: 4000
  params:
    oscillator: { type: sawtooth } # frequency unset (440 Hz), as in fireyejs
    analyser: { fftSize: 2048 }
    scriptProcessor: { bufferSize: 4096, inputChannels: 1, outputChannels: 1 }
    gain: 0
    callbackTimeoutMs: 1000
    resumeTimeoutMs: 300
  raw:
    - {
        name: timedOut,
        type: boolean,
        description: No onaudioprocess within callbackTimeoutMs ("AcTimeOut"),
      }
    - { name: binsSha256, type: string, nullable: true }
    - { name: binCount, type: integer, nullable: true }
    - { name: finiteBinSum, type: number, nullable: true }
    - { name: nonFiniteBins, type: integer, nullable: true }
    - { name: sampleRate, type: integer, unit: Hz, nullable: true }
    - { name: baseLatency, type: number, unit: s, nullable: true }
    - { name: outputLatency, type: number, unit: s, nullable: true }
    - { name: stateAtCreate, type: string, nullable: true }
    - { name: stateAtRead, type: string, nullable: true }
    - { name: firstCallbackMs, type: number, unit: ms, nullable: true }
    - {
        name: stateAfterClose,
        type: string,
        nullable: true,
        description: Anything but closed is a bug,
      }
  blobs:
    - {
        name: bins,
        mediaType: application/vnd.nunchi.f32le,
        description: The 1024 getFloatFrequencyData bins (dB),
      }
  derived:
    - {
        name: modeHash,
        algo: audio-fft-mode-v1,
        description: Most frequent bins hash over the runs,
      }
  sideEffects: [must_close_context]
  refs: ["research/aliexpress-webaudio-2026.md"]
  notes: stop() → disconnect() → close() on every path, including timeout and abort; covered by the Bluetooth multipoint regression test.

- id: audio.speech-voices
  # unchanged except:
  status: implemented
  timeoutMs: 1500
  params: { voicesChangedWaitMs: 800 }
  raw:
    - {
        name: voices,
        type: "object[]",
        description: "name, lang, localService, default, voiceURI in reported order",
      }
    - { name: waitedForVoicesChanged, type: boolean }
    - { name: voicesChangedFired, type: boolean }

- id: audio.codecs
  # unchanged except:
  status: implemented
  timeoutMs: 2000
  params: { types: audio-types-v1, decoding: audio-decoding-v1 } # codecs.ts
  raw:
    - {
        name: canPlayType,
        type: object,
        nullable: true,
        description: "'' | maybe | probably per MIME type",
      }
    - { name: mediaSource, type: object, nullable: true }
    - { name: managedMediaSource, type: object, nullable: true }
    - {
        name: decodingInfo,
        type: "object[]",
        nullable: true,
        description: "label, supported, smooth, powerEfficient, error (spatialRendering configurations included)",
      }

- id: media.video-codecs
  # unchanged except:
  status: implemented
  timeoutMs: 3000
  params: { types: video-types-v1, decoding: video-decoding-v1, encoding: video-encoding-v1 } # videoCodecs.ts
  raw:
    - { name: canPlayType, type: object, nullable: true }
    - { name: mediaSource, type: object, nullable: true }
    - { name: managedMediaSource, type: object, nullable: true }
    - {
        name: decodingInfo,
        type: "object[]",
        nullable: true,
        description: "file and media-source, SDR and PQ HDR configurations",
      }
    - {
        name: encodingInfo,
        type: "object[]",
        nullable: true,
        description: "record and webrtc at 720p30",
      }

- id: media.webcodecs
  # unchanged except:
  status: implemented
  timeoutMs: 3000
  params: { queries: webcodecs-queries-v1 } # decoders × 2 sizes × 2 preferences; encoders prefer-hardware only
  raw:
    - {
        name: available,
        type: object,
        description: Which of VideoDecoder,
        VideoEncoder,
        AudioDecoder,
        AudioEncoder exist,
      }
    - {
        name: results,
        type: "object[]",
        description: "kind, codec, width, height, hardwareAcceleration, sampleRate, numberOfChannels, supported, error",
      }

- id: media.eme
  # unchanged except:
  status: implemented
  timeoutMs: 3000
  params:
    keySystems: eme-queries-v1 # ClearKey; Widevine robustness, schemes, persistent licence; PlayReady (legacy, hardware); FairPlay
    distinctiveIdentifier: not-allowed
  raw:
    - {
        name: results,
        type: "object[]",
        description: "label, keySystem, supported, error, configuration (getConfiguration)",
      }
    - {
        name: commercialSkipped,
        type: boolean,
        description: Gecko probes ClearKey only (DRM notification bar),
      }

- id: media.rtc-capabilities
  # unchanged except:
  status: implemented
  timeoutMs: 1000
  raw:
    - {
        name: sender,
        type: object,
        nullable: true,
        description: "audio and video: codecs [mimeType, clockRate, channels, sdpFmtpLine, scalabilityModes], headerExtensions [uri, direction]",
      }
    - { name: receiver, type: object, nullable: true }

- id: media.sdp
  # unchanged except:
  status: implemented
  timeoutMs: 2000
  params:
    {
      transceivers: [audio recvonly, video recvonly],
      dataChannel: true,
      certificates: [ECDSA-P256, ECDSA-P384, RSASSA-PKCS1-v1_5-1024],
    }
  raw:
    - {
        name: sdp,
        type: string,
        nullable: true,
        description: createOffer() SDP as created (never applied,
        no candidates),
      }
    - {
        name: certificates,
        type: "object[]",
        description: "label, supported, error, fingerprintAlgorithms",
      }
  derived:
    - {
        name: normalizedSdp,
        algo: sdp-normalize-v1,
        description: Codec order,
        fmtp,
        extmap and ICE options without per-connection random values,
      }

- id: media.ice
  # unchanged except:
  status: implemented
  timeoutMs: 2500
  params: { gatherTimeoutMs: 2000, iceServers: configured } # STUN address scheme: track W4
  raw:
    - { name: iceServers, type: "string[]", description: STUN/TURN URLs used (never credentials) }
    - {
        name: candidates,
        type: "object[]",
        description: "candidate, sdpMid, sdpMLineIndex, foundation, component, priority, address, protocol, port, type, tcpType, relatedAddress, relatedPort, atMs",
      }
    - {
        name: endOfCandidates,
        type: integer,
        description: Empty-candidate events (per-section end markers),
      }
    - { name: gatheringComplete, type: boolean }
    - { name: gatheringMs, type: number, unit: ms, nullable: true }
    - { name: iceGatheringState, type: string, nullable: true }
```

## 2. Evidence-bundle specification (`docs/specs/evidence-bundle.md`, "Lossless formats")

Add one media type and make two existing ones precise:

| Data                       | Media type                         | Notes                                                                      |
| -------------------------- | ---------------------------------- | -------------------------------------------------------------------------- |
| Float arrays (not samples) | `application/vnd.nunchi.f32le`     | float32 little-endian (FFT bins, shader outputs); length in the raw record |
| Canvas pixels              | `application/vnd.nunchi.rgba8`     | add: **top row first**; WebGL `readPixels` output is flipped to this order |
| Audio samples              | `application/vnd.nunchi.pcm-f32le` | add: **one blob per channel**; the raw record lists them in channel order  |

Reason: FFT bins hold `-Infinity` (silence), so they cannot be JSON numbers and are not PCM. Bundle
extension for the new type: `.f32`.

## 3. Blob references (`docs/specs/collect-payload.md`, track W1 and W3)

- Raw records name multi-blob evidence by content address (`pngSha256`, `pcmSha256`, …), so a blob's
  `ref` is its SHA-256 hex. Adopted in #10 (`blobs[].ref == sha256`, SHA-256 `blobRefs`).
- Core (W1) needs a blob path; the runner currently drops binary evidence. Proposed API, which W2's
  collectors already call (structurally, until core declares it):

  ```ts
  interface EvidenceBlob { sha256: string; bytes: number; mediaType: string; data: Uint8Array }
  interface BlobSink { put(blob: EvidenceBlob): void }
  // CollectContext.blobs?: BlobSink — one sink per run
  // SignalResult.blobRefs — the run's distinct sha256 values, in put order
  // RunReport.blobs — every distinct blob with bytes, for the transport to inline or upload
  ```

  `sha256Hex` (WebCrypto with a pure fallback for insecure pages and workers) and the encoders live
  in `packages/sdk/src/collectors/_shared/`; W1 may move them to `core/`.
- Limits check: with `repeat: 2`, render.canvas2d produces at most 28 blob refs (7 scenes × PNG and
  RGBA × 2 runs) and audio.offline.variants at most 28, within `blobRefs` ≤ 32.

## 4. Side-effect checklist exceptions (plan §7.5) to accept or decide

The 3-engine side-effect test fails on any console error or warning except these:

| Engine   | Console output                                          | Cause and decision needed                                                                                                                                                                                                                                                      |
| -------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Chromium | `No available adapters.`                                | WebGPU unavailable (headless, blocklisted GPU); requesting an adapter is the only test. Accept.                                                                                                                                                                                |
| Firefox  | `WebGPU is disabled by blocklist.`                      | Same as above. Accept.                                                                                                                                                                                                                                                         |
| Firefox  | `Failed to create WebGL context: …`                     | No usable GL driver (headless Linux, blocklisted GPU). render.webgl-params stops after the first failure; render.webgl-image fails once per run. Accept.                                                                                                                       |
| Chromium | `ScriptProcessorNode is deprecated`                     | audio.live.fft (T4 research only) must replicate the original graph. Accept for T4.                                                                                                                                                                                            |
| Chrome   | `The AudioContext was not allowed to start…` (expected) | audio.live.props at T1 creates a live context before user activation, which Chrome warns about. Playwright's Chromium allows autoplay, so tests do not show it. Decide: (a) accept, (b) gate A4 on `userActivation` (tier T2 semantics), (c) read only when already activated. |
| Firefox  | `Request for font "…" blocked at visibility level N`    | Font probing under Firefox font-visibility protection. The known hidden font at the standard level ("Gill Sans") is skipped in Gecko; under ETP Strict or private browsing every blocked installed font warns. Accept as inherent to font probing.                             |

Avoided by design (no decision needed): Gecko `WEBGL_debug_renderer_info` deprecation and
`loseContext()` "WebGL context was lost." warnings (Gecko releases by shrinking the drawing buffer),
Chromium `WEBGL_polygon_mode`, Chromium PlayReady `.recommendation` key-system warnings (those two
key systems are not probed), Chromium WebGPU `powerPreference` warnings on Windows (only the default
adapter is requested there), Firefox `mathvariant` deprecation (Unicode math letters instead),
Chromium "Failed to parse video contentType" for Dolby Vision in `decodingInfo` on builds without it
(Dolby Vision stays in the silent `canPlayType` and `isTypeSupported` lists).

## 5. CI and repository settings (main session)

- `.github/workflows/ci.yml`: add a browser job (Ubuntu, `pnpm exec playwright install --with-deps`,
  `pnpm --filter @nunchi/sdk exec playwright test -c test/browser/playwright.w2.config.ts`) and add
  it to `ci-ok`. On Linux, WebKit has Web Audio and WebRTC (Playwright's Windows WebKit has neither),
  so the audio and Bluetooth regression tests run in all three engines there. W1's harness replaces
  the W2 config when it lands.
- `.gitignore`: add `test-results/` and `playwright-report/`. Until then the W2 config writes its
  output under `node_modules/.playwright-w2/`.

## 6. Open items for other tracks

- **W1**: blob sink (item 3); merge `playwright.w2.config.ts` and `test/fixtures/w2/harness.ts`
  into the shared harness; the runner starts every collector at once, so synchronous work in one
  collector (fonts, canvas) delays the timers of the others — the timeouts above include that
  headroom; a staged scheduler (plan §7.3) would let them shrink.
- **W3**: accept `application/vnd.nunchi.f32le`; store blobs by SHA-256 with the extensions above.
- **W4**: the STUN address scheme. `createIceCollector({ iceServers })` takes any `RTCIceServer[]`;
  the default instance gathers host candidates only. Session linking: match the server's STUN
  source address and port with the client's srflx candidate.
- **W5**: derivations named above (`canvas-noise-v1`, `font-detect-v1`, `audio-cpu-class-v1`,
  `audio-fft-mode-v1`, `sdp-normalize-v1`).
- **W6**: golden fixtures for the `goldenFixture` signals (canvas, WebGL, offline audio, codecs,
  RTC capabilities) from the pinned swiftshader environment.
- **W9**: exact FingerprintJS inputs available: `fpjs-text` and `fpjs-geometry` PNG bytes (rebuild
  the data URL as `data:image/png;base64,` + base64), the 52-font method with offsetWidth/Height, the
  audio `sumAbs` over samples 4500–5000, WebGL constant names and FPJS parameter set. Not exact:
  font preferences (no iframe zoom compensation). Request other inputs through the main session.
- **audio.decode (A3)**: Playwright engines give partial evidence only (FFmpeg-based decoders on
  every engine here). Validation needs Safari on macOS (AudioToolbox) and Chrome/Edge on Windows
  with Media Foundation paths before the status can move to `implemented`.
