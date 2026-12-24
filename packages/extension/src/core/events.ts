/**
 * Observer events: what the MAIN-world instrumentation records about a page's API calls.
 *
 * The same event stream feeds the browser extension (through the isolated-world relay) and the
 * Radar crawler (through a Playwright binding). Events carry raw facts about one call; deciding
 * whether a pattern of calls is fingerprinting happens later, in the pure detectors (`analyze`).
 *
 * Events cross a trust boundary: the page shares the DOM with the relay and can forge or flood
 * the channel. Consumers validate batches (`validateBatch`) and detectors read `data` fields
 * defensively.
 */

/** Version of the batch format below. Bump when a field changes meaning. */
export const OBSERVER_PROTOCOL_VERSION = 1;

/**
 * DOM event type the extension's MAIN-world observer dispatches its batches with, on its channel
 * (see `OBSERVER_CHANNEL_EVENT`). The same event with an empty detail is a ping.
 */
export const OBSERVER_DOM_EVENT = '__nunchi_observer_v1__';

/**
 * Handshake between the MAIN-world observer and the isolated-world relay, on the document: the
 * relay announces itself with `OBSERVER_HELLO_EVENT`; the observer answers (and announces itself)
 * with a `MouseEvent` of type `OBSERVER_CHANNEL_EVENT` whose `relatedTarget` is its channel, a
 * plain `EventTarget`. The relay listens on the channel and answers every event on it, and the
 * offer itself, with `OBSERVER_ACK_EVENT` on the channel.
 *
 * `document.open()` erases every listener on the document, its window and the nodes in it; the
 * channel is none of those, so it outlives that. Both scripts run before any page script, and the
 * observer offers the channel only until a relay has acknowledged it, so the page never gets it;
 * after that, a hello gets a ping on the channel and no offer.
 */
export const OBSERVER_HELLO_EVENT = '__nunchi_observer_hello_v1__';
export const OBSERVER_CHANNEL_EVENT = '__nunchi_observer_channel_v1__';
export const OBSERVER_ACK_EVENT = '__nunchi_observer_ack_v1__';

/** Name of the Playwright binding the Radar build of the observer reports to. */
export const RADAR_BINDING_NAME = '__nunchiRadarEmit';

export const EVENT_KINDS = [
  'canvas.readback',
  'webgl.param',
  'webgl.extension',
  'webgl.enumerate',
  'webgpu.adapter-info',
  'audio.graph',
  'audio.readback',
  'audio.handler',
  'audio.render',
  'audio.close',
  'audio.output',
  'font.family',
  'font.local-access',
  'rtc.peer',
  'rtc.gather',
  'rtc.media',
  'rtc.read',
  'net.request',
  'worker.start',
] as const;

export type EventKind = (typeof EVENT_KINDS)[number];

/** The first page script frame on the call stack (our own wrapper frames are skipped). */
export interface ScriptRef {
  url: string;
  line?: number;
  col?: number;
}

export interface ObserverEvent {
  /** Sequence number within the document, starting at 1. */
  seq: number;
  /** Milliseconds since the document's time origin (`performance.now()`). */
  t: number;
  kind: EventKind;
  /** The instrumented API, for example `HTMLCanvasElement.toDataURL`. */
  api: string;
  script?: ScriptRef;
  /** Top page frames, `url:line:col` with the function name when known. */
  stack?: string[];
  /** Kind-specific facts. See the `*Data` interfaces below for the shapes the observer emits. */
  data: Record<string, unknown>;
}

/** The document a batch came from. `id` is random per document, 16 lower-case hex digits. */
export interface DocRef {
  id: string;
  url: string;
  top: boolean;
  /**
   * The document's origin (`https://widget.example`, or `null` when it is opaque), as the browser
   * or the extension's isolated world tells it, never as the page does: the observer's batches do
   * not carry it and `validateBatch` drops it. Only the extension's background sets it. It tells
   * whose code runs in a document without a URL of its own (`about:blank`, `about:srcdoc`).
   * For a sandboxed `srcdoc` document, whose own origin is opaque, it is the origin of the frame
   * that holds it: only that frame can write a `srcdoc`, so the code is that frame's.
   */
  origin?: string;
  /** The document's own origin is opaque (a sandboxed frame); `origin` names its owner. */
  sandboxed?: true;
}

export interface ObserverBatch {
  v: typeof OBSERVER_PROTOCOL_VERSION;
  doc: DocRef;
  events: ObserverEvent[];
  /** Calls not reported individually because their per-API budget ran out, by `kind api`. */
  suppressed?: Record<string, number>;
  /** Recorded events that were lost on the way: too large, cut by a limit, or not delivered. */
  dropped?: number;
}

/** An event together with the document it came from: the unit the detectors work on. */
export interface PageEvent extends ObserverEvent {
  doc: DocRef;
}

// ── Data shapes emitted by the observer (documentation and emit-side typing) ────────────────────

export type CanvasContextType = '2d' | 'webgl' | 'webgl2' | 'bitmaprenderer' | 'webgpu' | 'none';

export interface CanvasReadbackData {
  canvas: number;
  method: 'toDataURL' | 'toBlob' | 'getImageData' | 'convertToBlob' | 'readPixels';
  context: CanvasContextType;
  width: number;
  height: number;
  /** Size of the region read by `getImageData` and `readPixels`. */
  regionWidth?: number;
  regionHeight?: number;
  /** Requested image type for encoders; `image/png` when the page did not pass one. */
  mime?: string;
  /** Text was drawn on the canvas (`fillText` or `strokeText`) before the readback. */
  text: boolean;
  /** The canvas element was attached to the document at readback time. */
  connected: boolean;
  offscreen: boolean;
}

/** A worker, service worker or worklet the page started (`worker.start`). */
export interface WorkerStartData {
  type: 'dedicated' | 'shared' | 'service' | 'worklet';
  /** Where its script comes from; `other` when the observer could not tell. */
  scheme: 'http' | 'https' | 'blob' | 'data' | 'other';
  /** The script's URL, without the fragment, for http and https only. */
  url?: string;
  /** Started as a module (`{ type: 'module' }`). */
  module?: boolean;
  /**
   * A shared worker's name as the browser turns it into text (`''` when none was given), cut to
   * 200 characters; absent when it could not be read without running page code.
   */
  name?: string;
  /** The name was longer than 200 characters and `name` holds its start. */
  nameCut?: true;
  /**
   * The scope a service worker was registered for, for http and https scripts; absent when it
   * was not read.
   */
  scope?: string;
}

export interface AudioNodeInfo {
  id: number;
  /** Interface name, for example `OscillatorNode`. */
  type: string;
  oscillatorType?: string;
  frequency?: number;
  /**
   * What the page asked of a `GainNode` by then: 0 when it lets nothing through, else the value
   * last asked for, or the one it was created with. Not read from the getter, which follows the
   * audio thread and can still return the value from before a write.
   */
  gain?: number;
  /**
   * A signal is connected to the gain parameter (an envelope or LFO driving it), so the gain is
   * whatever that signal makes it, which `gain` does not show.
   */
  gainModulated?: true;
  fftSize?: number;
  bufferSize?: number;
  compressor?: { threshold: number; knee: number; ratio: number; attack: number; release: number };
}

export interface AudioGraphData {
  ctx: number;
  offline: boolean;
  state: string;
  sampleRate: number;
  /**
   * Why the snapshot was taken: `connect-destination`, `readback`, `handler`, `render`, `source`
   * when an oscillator first reaches an analyser or a processor, or `hidden` when the page read
   * one that reaches the speakers through gains at zero only.
   */
  reason: string;
  nodes: AudioNodeInfo[];
  /** Directed connections `[from, to]` between node ids. */
  edges: [number, number][];
  destination?: number;
}

/**
 * Whether a context with a `hidden` snapshot is heard: `audible` false a moment after the page read
 * the graph, or when it was closed, if it ran; and true if it ever is heard after that.
 */
export interface AudioOutputData {
  ctx: number;
  audible: boolean;
  state: string;
}

export type FontVia = 'canvas' | 'css' | 'fontfaceset';

export interface NetRequestData {
  url: string;
  method?: string;
  /** Request body size in bytes (UTF-16 code units for strings) when the observer can tell. */
  bodyBytes?: number;
  target: string;
}
