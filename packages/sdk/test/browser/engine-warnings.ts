/**
 * Console messages the engines print for what collectors do on purpose; `expectClean()` ignores
 * them. One list for every track's browser tests (W1 and W2 share the harness), so that a warning
 * allowed for one PR neither breaks nor hides another's: add an entry here, with the collector
 * that causes it, instead of a local list.
 */
export const KNOWN_ENGINE_WARNINGS: readonly RegExp[] = [
  // Firefox 159 logs this whenever CompressionStream runs, even in an empty page, and the SDK
  // gzips every payload.
  /The execution of microtasks on this page was reordered to avoid unsafe execution/,
  // Firefox reports every deliberate WEBGL_lose_context release, which plan §7.5 requires.
  /WebGL context was lost\./,
  // Firefox flags every devicemotion and deviceorientation listener as deprecated;
  // hw.motion-sensors (T2, after interaction, touch-capable devices only) needs them.
  /Use of the (motion|orientation) sensor is deprecated\./,
  // Firefox without usable WebGL (no GPU or GL driver, as on CI runners) reports every failed
  // context creation: engine.context-consistency (W1) and render.webgl-* (W2) record that no
  // context was available.
  /Failed to create WebGL context/,
  // W2, render.webgpu: WebGPU unavailable (headless, no or blocklisted GPU); requesting an adapter
  // is the only way to find out.
  /No available adapters\./,
  /WebGPU is disabled by blocklist/,
  // W2, render.fonts: Firefox reports each installed font its font-visibility protection hides;
  // the library font lists must be probed in full (review sdk-render-1).
  /Request for font ".*" blocked at visibility level/,
];
