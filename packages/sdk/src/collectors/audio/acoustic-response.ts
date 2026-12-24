import { readProp } from '../../core/read.js';
import type { CollectContext } from '../../core/types.js';
import { encodeJs, type JsValue, jsNumber } from '../_shared/jsvalue.js';
import { hiddenError, type ParamCollector, pageHidden, sleep, within } from '../_shared/util.js';
import { type AudioContextCtor, audioContextOf, closeContext } from './context.js';

/**
 * What the visitor grants in the consent UI, besides `microphone`, before audio.acoustic-response
 * runs: that the page may play a short, audible sweep through the speakers. The microphone grant
 * alone does not say that a sound will play.
 */
export const ACOUSTIC_RESPONSE_GRANT = 'acoustic-response';

/**
 * Registry `params` of audio.acoustic-response (catalog A9). The sweep is an exponential sine
 * sweep, faded in and out, at a low fixed gain. The microphone's processing is turned off where
 * the browser allows it, because echo cancellation removes exactly the speaker signal measured
 * here. Bands are third-octave centres; each band covers centre × 2^(±1/6).
 */
export const ACOUSTIC_RESPONSE_PARAMS = Object.freeze({
  constraints: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  sweep: { fromHz: 200, toHz: 12_000, durationMs: 1000, fadeMs: 20, gain: 0.05 },
  noiseMs: 250,
  tailMs: 150,
  analyser: { fftSize: 4096, smoothingTimeConstant: 0 },
  pollMs: 20,
  resumeTimeoutMs: 500,
  bandsHz: [
    250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000,
    10_000,
  ],
} as const);

/** Raw value of audio.acoustic-response. No audio is recorded or sent: only band levels. */
export interface AcousticResponseRaw {
  readonly sampleRate: JsValue;
  /** Seconds (jsvalue). */
  readonly baseLatency: JsValue;
  readonly outputLatency: JsValue;
  /**
   * The processing flags the microphone track reports after the request to turn them off:
   * echoCancellation, noiseSuppression, autoGainControl (null where the browser does not say).
   */
  readonly processing: { readonly [key: string]: JsValue };
  /**
   * Per band of params.bandsHz: mean level before the sweep, in dB of the analyser. Null when the
   * band had no power at all: no analyser bin falls in it, or the input was digital silence (every
   * bin at -Infinity dB, as from a muted or fake microphone).
   */
  readonly noiseDb: (number | null)[];
  /** Per band: highest level while the sweep played (and its tail), in dB; null as for noiseDb. */
  readonly responseDb: (number | null)[];
  /** Analyser reads that went into noiseDb and into responseDb. */
  readonly noiseFrames: number;
  readonly sweepFrames: number;
  /** State after teardown; anything but `closed` is a bug. */
  readonly stateAfterClose: string | null;
}

/** Live contexts and streams a run opened and has not released yet; `cleanup()` releases them. */
const openContexts = new Set<AudioContext>();
const openStreams = new Set<MediaStream>();

function call(target: unknown, method: string, ...args: unknown[]): unknown {
  const fn = readProp(target, method);
  return typeof fn === 'function' ? (fn as (...a: unknown[]) => unknown).apply(target, args) : null;
}

function stopStream(stream: MediaStream): void {
  const tracks = call(stream, 'getTracks');
  if (Array.isArray(tracks)) for (const track of tracks) call(track, 'stop');
  openStreams.delete(stream);
}

/** The exponential sine sweep of params.sweep at `sampleRate`, faded in and out. */
export function sweepSamples(sampleRate: number): Float32Array<ArrayBuffer> {
  const { fromHz, toHz, durationMs, fadeMs } = ACOUSTIC_RESPONSE_PARAMS.sweep;
  const length = Math.round((sampleRate * durationMs) / 1000);
  const fade = Math.round((sampleRate * fadeMs) / 1000);
  const seconds = durationMs / 1000;
  const rate = Math.log(toHz / fromHz);
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const phase = ((2 * Math.PI * fromHz * seconds) / rate) * (Math.exp((t / seconds) * rate) - 1);
    const envelope = Math.min(1, i / fade, (length - 1 - i) / fade);
    samples[i] = Math.sin(phase) * Math.max(0, envelope);
  }
  return samples;
}

/** Bin ranges [first, last] of each band for an analyser of `binCount` bins at `sampleRate`. */
export function bandBins(sampleRate: number, binCount: number): Array<readonly [number, number]> {
  const binHz = sampleRate / 2 / binCount;
  return ACOUSTIC_RESPONSE_PARAMS.bandsHz.map((centre) => {
    const low = Math.ceil((centre * 2 ** (-1 / 6)) / binHz);
    const high = Math.min(binCount - 1, Math.floor((centre * 2 ** (1 / 6)) / binHz));
    return [low, high] as const;
  });
}

/** Mean power of each band in one read of dB bins, as linear power (0 for an empty band). */
export function bandPowers(
  bins: Float32Array,
  ranges: ReadonlyArray<readonly [number, number]>,
): number[] {
  return ranges.map(([low, high]) => {
    if (high < low) return 0;
    let sum = 0;
    for (let i = low; i <= high; i++) {
      const db = bins[i] ?? Number.NEGATIVE_INFINITY;
      sum += Number.isFinite(db) ? 10 ** (db / 10) : 0;
    }
    return sum / (high - low + 1);
  });
}

/** Linear power to dB; null for no power at all. */
export function toDb(power: number): number | null {
  return power > 0 && Number.isFinite(power) ? 10 * Math.log10(power) : null;
}

function state(audio: BaseAudioContext): string | null {
  const value = readProp(audio, 'state');
  return typeof value === 'string' ? value : null;
}

interface Measured {
  readonly noise: number[];
  readonly response: number[];
  readonly noiseFrames: number;
  readonly sweepFrames: number;
}

async function measure(
  ctx: CollectContext,
  audio: AudioContext,
  stream: MediaStream,
  nodes: AudioNode[],
): Promise<Measured> {
  const params = ACOUSTIC_RESPONSE_PARAMS;
  const input = audio.createMediaStreamSource(stream);
  nodes.push(input);
  const analyser = audio.createAnalyser();
  nodes.push(analyser);
  analyser.fftSize = params.analyser.fftSize;
  analyser.smoothingTimeConstant = params.analyser.smoothingTimeConstant;
  // The microphone goes to the analyser only, never to the speakers: no feedback loop.
  input.connect(analyser);
  const bins = new Float32Array(analyser.frequencyBinCount);
  const ranges = bandBins(audio.sampleRate, bins.length);

  const noise = ranges.map(() => 0);
  let noiseFrames = 0;
  const noiseEnd = ctx.env.now() + params.noiseMs;
  while (ctx.env.now() < noiseEnd && !ctx.signal.aborted) {
    await sleep(params.pollMs, ctx.signal);
    analyser.getFloatFrequencyData(bins);
    bandPowers(bins, ranges).forEach((power, band) => {
      noise[band] = (noise[band] ?? 0) + power;
    });
    noiseFrames++;
  }
  const response = ranges.map(() => 0);
  let sweepFrames = 0;
  // Nothing plays once the run was stopped, the time limit included.
  if (!ctx.signal.aborted) {
    const samples = sweepSamples(audio.sampleRate);
    const buffer = audio.createBuffer(1, samples.length, audio.sampleRate);
    buffer.copyToChannel(samples, 0);
    const source = audio.createBufferSource();
    source.buffer = buffer;
    const gain = audio.createGain();
    gain.gain.value = params.sweep.gain;
    nodes.push(source, gain);
    source.connect(gain);
    gain.connect(audio.destination);
    source.start();
    const sweepEnd = ctx.env.now() + params.sweep.durationMs + params.tailMs;
    while (ctx.env.now() < sweepEnd && !ctx.signal.aborted) {
      await sleep(params.pollMs, ctx.signal);
      // The tab was hidden while the sweep played: stop the sound, keep no value.
      if (pageHidden(ctx.env.global)) {
        call(source, 'stop');
        throw hiddenError();
      }
      analyser.getFloatFrequencyData(bins);
      bandPowers(bins, ranges).forEach((power, band) => {
        response[band] = Math.max(response[band] ?? 0, power);
      });
      sweepFrames++;
    }
  }
  return {
    noise: noise.map((sum) => (noiseFrames > 0 ? sum / noiseFrames : 0)),
    response,
    noiseFrames,
    sweepFrames,
  };
}

async function release(
  audio: AudioContext | null,
  stream: MediaStream | null,
  nodes: AudioNode[],
): Promise<void> {
  for (const node of nodes) {
    call(node, 'stop');
    call(node, 'disconnect');
  }
  if (stream) stopStream(stream);
  if (audio) {
    try {
      await closeContext(audio);
    } finally {
      openContexts.delete(audio);
    }
  }
}

/** The track's processing flags after the request to turn them off. */
function processing(stream: MediaStream): { [key: string]: JsValue } {
  const track = (call(stream, 'getAudioTracks') as MediaStreamTrack[] | null)?.[0];
  const settings = call(track, 'getSettings');
  const out: { [key: string]: JsValue } = {};
  for (const key of Object.keys(ACOUSTIC_RESPONSE_PARAMS.constraints).sort()) {
    const value =
      settings !== null && typeof settings === 'object'
        ? (settings as Record<string, unknown>)[key]
        : undefined;
    out[key] = value === undefined ? null : encodeJs(value);
  }
  return out;
}

/**
 * Speaker-to-microphone response (registry: audio.acoustic-response, catalog A9). Research only
 * (T4) and behind explicit consent: the runner starts it only from `collectAfterConsent` (the
 * consent click, never from `collect()`), with the `microphone` grant and the
 * ACOUSTIC_RESPONSE_GRANT, after user activation, in a secure context and a visible page. It
 * plays a one-second sweep at low volume that the visitor hears, and reads the microphone's
 * spectrum in third-octave bands: first the room before the sweep, then the sweep. Only band
 * levels leave the page; no audio is kept. The tracks are stopped and the context closed on every
 * path, also on timeout.
 */
export const acousticResponseCollector: ParamCollector<AcousticResponseRaw> = {
  id: 'audio.acoustic-response',
  version: 1,
  tier: 'T4',
  stability: 'S',
  cost: 'heavy',
  contexts: ['window'],
  requires: {
    secureContext: true,
    userActivation: true,
    permission: ['microphone', ACOUSTIC_RESPONSE_GRANT],
    consentCall: true,
  },
  timeoutMs: 30_000,
  params: ACOUSTIC_RESPONSE_PARAMS,
  supports: (env) =>
    audioContextOf(env.global) !== null &&
    typeof readProp(readProp(readProp(env.global, 'navigator'), 'mediaDevices'), 'getUserMedia') ===
      'function',
  async collect(ctx) {
    // A hidden tab neither hears the sweep usefully nor should surprise anyone with a sound.
    if (pageHidden(ctx.env.global)) throw hiddenError();
    const Live = audioContextOf(ctx.env.global) as AudioContextCtor;
    const mediaDevices = readProp(readProp(ctx.env.global, 'navigator'), 'mediaDevices');
    // Once the prompt is answered the stream opens even if the run gave up waiting, so it is
    // stopped on every path below.
    const stream = await (mediaDevices as MediaDevices).getUserMedia({
      audio: ACOUSTIC_RESPONSE_PARAMS.constraints,
      video: false,
    });
    openStreams.add(stream);
    const nodes: AudioNode[] = [];
    let audio: AudioContext | null = null;
    try {
      if (ctx.signal.aborted) throw new Error('stopped before the sweep');
      audio = new Live();
      openContexts.add(audio);
      if (state(audio) !== 'running') {
        await within(
          audio.resume().catch(() => undefined),
          ACOUSTIC_RESPONSE_PARAMS.resumeTimeoutMs,
          undefined,
          ctx.signal,
        );
      }
      // A context that is not running plays nothing and reads nothing: no value to report.
      const running = state(audio);
      if (running !== 'running') {
        throw Object.assign(new Error(`the AudioContext did not start (state ${running})`), {
          name: 'InvalidStateError',
        });
      }
      if (pageHidden(ctx.env.global)) throw hiddenError();
      const measured = await measure(ctx, audio, stream, nodes);
      const raw = {
        sampleRate: jsNumber(readProp(audio, 'sampleRate')),
        baseLatency: jsNumber(readProp(audio, 'baseLatency')),
        outputLatency: jsNumber(readProp(audio, 'outputLatency')),
        processing: processing(stream),
        noiseDb: measured.noise.map(toDb),
        responseDb: measured.response.map(toDb),
        noiseFrames: measured.noiseFrames,
        sweepFrames: measured.sweepFrames,
      };
      await release(audio, stream, nodes);
      return { ...raw, stateAfterClose: state(audio) };
    } finally {
      await release(audio, stream, nodes);
    }
  },
  async cleanup() {
    for (const stream of [...openStreams]) stopStream(stream);
    await Promise.all([...openContexts].map((audio) => release(audio, null, [])));
  },
};
