import { readProp } from '../../core/read.js';
import type { CollectContext } from '../../core/types.js';
import { emitBlob, float32LE, MEDIA_TYPE } from '../_shared/blob.js';
import { encodeJs, type JsValue, jsNumber } from '../_shared/jsvalue.js';
import { globalFunction, isThenable, within } from '../_shared/util.js';

export type OfflineAudioContextCtor = new (
  channels: number,
  length: number,
  sampleRate: number,
) => OfflineAudioContext;

export type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

export function offlineAudioContextOf(global: object): OfflineAudioContextCtor | null {
  return globalFunction(global, 'OfflineAudioContext', 'webkitOfflineAudioContext');
}

/** Live (output-device) context constructor. Every instance must be closed (plan §7.5). */
export function audioContextOf(global: object): AudioContextCtor | null {
  return globalFunction(global, 'AudioContext', 'webkitAudioContext');
}

/**
 * Renders an offline graph. Supports the promise API and the legacy `oncomplete` callback of
 * `webkitOfflineAudioContext`, whichever settles first.
 */
export function renderOffline(context: OfflineAudioContext): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      action();
    };
    context.oncomplete = (event) => settle(() => resolve(event.renderedBuffer));
    let rendering: unknown;
    try {
      rendering = context.startRendering();
    } catch (error) {
      settle(() => reject(error));
      return;
    }
    if (isThenable<AudioBuffer>(rendering)) {
      rendering.then(
        (buffer) => settle(() => resolve(buffer)),
        (error: unknown) => settle(() => reject(error)),
      );
    }
  });
}

/**
 * Decodes `data` (detached by the call) with the promise API or the legacy callbacks of old
 * WebKit, whichever settles first.
 */
export function decodeAudio(audio: BaseAudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      action();
    };
    let decoding: unknown;
    try {
      decoding = audio.decodeAudioData(
        data,
        (buffer) => settle(() => resolve(buffer)),
        (error) => settle(() => reject(error ?? new Error('decodeAudioData failed'))),
      );
    } catch (error) {
      settle(() => reject(error));
      return;
    }
    if (isThenable<AudioBuffer>(decoding)) {
      decoding.then(
        (buffer) => settle(() => resolve(buffer)),
        (error: unknown) => settle(() => reject(error)),
      );
    }
  });
}

/** Upper bound for waiting on `close()`; real engines settle it within a few milliseconds. */
const CLOSE_WAIT_MS = 1000;

/**
 * Closes a live context and waits until it is closed. Never throws, and never skips `close()` on
 * doubt: a page or a privacy shim may have replaced `state` or `close` with members that throw, so
 * both are read defensively, and only a readable `closed` state counts as already closed. An open
 * live context keeps the audio output device busy (plan §2.5), so every path must reach `close()`.
 * The wait is bounded, so a `close()` that never settles cannot hang the run or its cleanup.
 */
export async function closeContext(context: BaseAudioContext): Promise<void> {
  if (readProp(context, 'state') === 'closed') return;
  try {
    const close = readProp(context, 'close');
    if (typeof close !== 'function') return;
    const closing: unknown = (close as () => unknown).call(context);
    await within(Promise.resolve(closing), CLOSE_WAIT_MS, undefined);
  } catch {
    // Already closing or closed; the state check in the regression test covers the outcome.
  }
}

/** Per-channel evidence of a rendered buffer: the PCM blob plus summary values. */
export interface ChannelEvidence {
  /** Content address of the channel's float32 little-endian PCM blob. */
  readonly pcmSha256: string;
  /** Sum of absolute sample values in order (jsvalue: NaN or ±Infinity are tagged). */
  readonly sumAbs: JsValue;
  /** Signed sum of sample values in order (jsvalue). */
  readonly sum: JsValue;
  /** Number of distinct sample values (SameValueZero, as a `Set` counts them). */
  readonly uniqueSamples: number;
  /** Number of NaN or infinite samples. */
  readonly nonFinite: number;
}

export function sampleStats(samples: Float32Array): Omit<ChannelEvidence, 'pcmSha256'> {
  let sumAbs = 0;
  let sum = 0;
  let nonFinite = 0;
  for (const value of samples) {
    if (!Number.isFinite(value)) nonFinite++;
    sumAbs += Math.abs(value);
    sum += value;
  }
  return {
    sumAbs: encodeJs(sumAbs),
    sum: encodeJs(sum),
    uniqueSamples: new Set(samples).size,
    nonFinite,
  };
}

export async function channelEvidence(
  ctx: CollectContext,
  buffer: AudioBuffer,
): Promise<ChannelEvidence[]> {
  const channels: ChannelEvidence[] = [];
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const samples = buffer.getChannelData(channel);
    const pcm = await emitBlob(ctx, MEDIA_TYPE.pcmF32le, float32LE(samples));
    channels.push({ pcmSha256: pcm.sha256, ...sampleStats(samples) });
  }
  return channels;
}

/** `DynamicsCompressorNode.reduction` is a number today and was an AudioParam in old engines. */
export function compressorReduction(node: DynamicsCompressorNode): JsValue {
  const reduction: unknown = node.reduction;
  if (typeof reduction === 'number') return jsNumber(reduction);
  if (typeof reduction === 'object' && reduction !== null && 'value' in reduction) {
    return jsNumber((reduction as { value: unknown }).value);
  }
  return null;
}
