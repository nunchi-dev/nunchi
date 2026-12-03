import { readProp } from '../../core/read.js';
import type { CollectContext, SignalError } from '../../core/types.js';
import { emitBlob, float32LE, MEDIA_TYPE } from '../_shared/blob.js';
import { type JsValue, jsNumber } from '../_shared/jsvalue.js';
import { EVENT_LOOP_TIMEOUT_MS, errorOf, type ParamCollector, within } from '../_shared/util.js';
import {
  type ChannelEvidence,
  channelEvidence,
  compressorReduction,
  type OfflineAudioContextCtor,
  offlineAudioContextOf,
  renderOffline,
  sampleStats,
} from './context.js';
import { OFFLINE_COMPRESSOR_PARAMS } from './offlineClassic.js';

const SAMPLE_RATE = 44100;
const LENGTH = 5000;
/** Render-quantum aligned frame (32 × 128) at which the analyser variant suspends. */
const SUSPEND_FRAME = 4096;
/**
 * Ends a render that never completes (a stuck suspend/resume, an engine that does not render
 * offline in a hidden page) so that the other variants are still reported. A healthy render takes
 * milliseconds, but in Firefox starting and completing one, and the analyser variant's suspend,
 * each need a main-thread turn, which other collectors can delay by seconds; every variant starts
 * at once, so this is one deadline for the run, a second before the run's own timeout so that the
 * blobs of the rendered variants still fit.
 */
const VARIANT_TIMEOUT_MS = EVENT_LOOP_TIMEOUT_MS - 1000;

interface VariantSpec {
  readonly name: string;
  readonly channels: number;
  /** Builds the graph before rendering; may return a reader for evidence beyond the buffer. */
  build(
    audio: OfflineAudioContext,
    ctx: CollectContext,
  ): (() => Promise<AnalyserExtra>) | undefined;
}

/** Extra evidence of the `compressor-analyser` variant (Signifyd and CreepJS style statistics). */
export interface AnalyserExtra {
  /** Where the analyser was read: at `suspend()` or, where offline suspend is missing, after rendering. */
  readonly readAt: 'suspend' | 'after-render';
  readonly fftSize: number;
  readonly frequencyBinCount: number;
  /** f32le blob of `getFloatFrequencyData` (dB; may hold -Infinity). */
  readonly frequencySha256: string;
  readonly frequencyFiniteSum: JsValue;
  readonly frequencyNonFinite: number;
  /** f32le blob of `getFloatTimeDomainData`. */
  readonly timeDomainSha256: string;
  readonly timeDomainSum: JsValue;
  readonly byteFrequencySum: number;
  readonly compressorReduction: JsValue;
}

/** One rendered graph. Failures stay per variant so that one unsupported node never hides the rest. */
export interface OfflineVariant {
  readonly name: string;
  readonly error: SignalError | null;
  readonly sampleRate: number | null;
  readonly length: number | null;
  readonly channels: readonly ChannelEvidence[];
  readonly extra: AnalyserExtra | null;
}

/**
 * ThumbmarkJS 1.13.0 `createAudioFingerprint` (MIT), in the shape W9's adapter reads
 * (docs/proposals/W9-contract.md §2): sine 1000 Hz into the compressor with release 0.2.
 */
export interface ThumbmarkAudioVariant {
  readonly name: 'thumbmark';
  readonly error: SignalError | null;
  readonly sampleRate: number | null;
  readonly length: number | null;
  /** `sumAbs += Math.abs(sample)` over all samples in order. */
  readonly sumAbs: JsValue;
  readonly pcmSha256: string | null;
  readonly destinationMaxChannelCount: JsValue;
  readonly bufferSourceChannelCountMode: string | null;
}

type ParamTriple = readonly [defaultValue: JsValue, minValue: JsValue, maxValue: JsValue];

/** Engine defaults of node attributes and AudioParam ranges (CreepJS-style engine evidence). */
export interface NodeDefaults {
  readonly analyser: Readonly<Record<string, JsValue>>;
  readonly biquad: Readonly<Record<string, ParamTriple | JsValue>>;
  readonly compressor: Readonly<Record<string, ParamTriple | JsValue>>;
  readonly oscillator: Readonly<Record<string, ParamTriple | JsValue>>;
  readonly gain: ParamTriple | null;
  readonly delayTime: ParamTriple | null;
  readonly panner: Readonly<Record<string, JsValue>>;
  readonly destinationMaxChannelCount: JsValue;
}

/** Raw value of audio.offline.variants (catalog A2). PCM of every channel travels as a blob. */
export interface OfflineVariantsRaw {
  readonly variants: readonly (OfflineVariant | ThumbmarkAudioVariant)[];
  readonly nodeDefaults: NodeDefaults | null;
}

const oscillator = (
  audio: OfflineAudioContext,
  type: OscillatorType,
  frequency: number,
): OscillatorNode => {
  const node = audio.createOscillator();
  node.type = type;
  node.frequency.value = frequency;
  return node;
};

/** Variant table; registry `params.variants` lists the names in this order. */
export const OFFLINE_VARIANTS: readonly VariantSpec[] = [
  {
    name: 'osc-sawtooth',
    channels: 1,
    build(audio) {
      const source = oscillator(audio, 'sawtooth', 440);
      source.connect(audio.destination);
      source.start(0);
      return undefined;
    },
  },
  {
    name: 'osc-square',
    channels: 1,
    build(audio) {
      const source = oscillator(audio, 'square', 1000);
      source.connect(audio.destination);
      source.start(0);
      return undefined;
    },
  },
  {
    name: 'osc-custom',
    channels: 1,
    build(audio) {
      const source = oscillator(audio, 'sine', 880);
      const real = Float32Array.from([0, 1, 0.5, 0.25, 0.125]);
      const imag = Float32Array.from([0, 0, 0.3, 0.1, 0.05]);
      source.setPeriodicWave(audio.createPeriodicWave(real, imag));
      source.connect(audio.destination);
      source.start(0);
      return undefined;
    },
  },
  {
    name: 'biquad-lowpass',
    channels: 1,
    build(audio) {
      const source = oscillator(audio, 'triangle', 10000);
      const filter = audio.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 1500;
      filter.Q.value = 8;
      source.connect(filter);
      filter.connect(audio.destination);
      source.start(0);
      return undefined;
    },
  },
  {
    name: 'biquad-peaking',
    channels: 1,
    build(audio) {
      const source = oscillator(audio, 'sawtooth', 440);
      const filter = audio.createBiquadFilter();
      filter.type = 'peaking';
      filter.frequency.value = 3000;
      filter.Q.value = 1;
      filter.gain.value = 12;
      source.connect(filter);
      filter.connect(audio.destination);
      source.start(0);
      return undefined;
    },
  },
  {
    name: 'waveshaper-4x',
    channels: 1,
    build(audio) {
      const source = oscillator(audio, 'sine', 1000);
      const drive = audio.createGain();
      drive.gain.value = 2;
      const shaper = audio.createWaveShaper();
      const curve = new Float32Array(257);
      for (let i = 0; i < curve.length; i++) curve[i] = Math.tanh(3 * (i / 128 - 1));
      shaper.curve = curve;
      shaper.oversample = '4x';
      source.connect(drive);
      drive.connect(shaper);
      shaper.connect(audio.destination);
      source.start(0);
      return undefined;
    },
  },
  {
    name: 'convolver',
    channels: 1,
    build(audio) {
      const source = oscillator(audio, 'sawtooth', 1000);
      const impulse = audio.createBuffer(1, 512, SAMPLE_RATE);
      const data = impulse.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.exp(-i / 64) * Math.cos(i * 0.3);
      const convolver = audio.createConvolver();
      convolver.normalize = true;
      convolver.buffer = impulse;
      source.connect(convolver);
      convolver.connect(audio.destination);
      source.start(0);
      return undefined;
    },
  },
  {
    // Equal power, not HRTF. In Chromium an offline context with an HRTF panner can stall for
    // good when its render starts before the HRTF database has begun loading, which a busy CPU
    // makes likely, and a stalled context then keeps the page from unloading: 5 of 12 cold
    // Chromium runs under CPU load never rendered and could not leave the page, none of 120
    // equal-power renders did (W1's leave test hung the same way on the Linux CI runner).
    name: 'panner-equalpower',
    channels: 2,
    build(audio) {
      const source = oscillator(audio, 'sine', 1000);
      const panner = audio.createPanner();
      panner.panningModel = 'equalpower';
      if (panner.positionX) {
        panner.positionX.value = 1;
        panner.positionY.value = 0.5;
        panner.positionZ.value = -1;
      } else {
        (panner as unknown as { setPosition(x: number, y: number, z: number): void }).setPosition(
          1,
          0.5,
          -1,
        );
      }
      source.connect(panner);
      panner.connect(audio.destination);
      source.start(0);
      return undefined;
    },
  },
  {
    name: 'iir',
    channels: 1,
    build(audio) {
      const source = oscillator(audio, 'triangle', 10000);
      const filter = audio.createIIRFilter([0.0675, 0.135, 0.0675], [1, -1.143, 0.413]);
      source.connect(filter);
      filter.connect(audio.destination);
      source.start(0);
      return undefined;
    },
  },
  {
    name: 'param-automation',
    channels: 1,
    build(audio) {
      const source = oscillator(audio, 'sine', 440);
      const gain = audio.createGain();
      gain.gain.setValueAtTime(0, 0);
      gain.gain.linearRampToValueAtTime(1, 0.03);
      gain.gain.exponentialRampToValueAtTime(0.01, 0.07);
      gain.gain.setTargetAtTime(0.5, 0.08, 0.005);
      gain.gain.setValueCurveAtTime(Float32Array.from([0.5, 0.2, 0.9, 0.1]), 0.1, 0.01);
      source.connect(gain);
      gain.connect(audio.destination);
      source.start(0);
      return undefined;
    },
  },
  {
    name: 'compressor-analyser',
    channels: 1,
    build(audio, ctx) {
      const { oscillator: osc, compressor } = OFFLINE_COMPRESSOR_PARAMS;
      const source = oscillator(audio, osc.type, osc.frequency);
      const dynamics = audio.createDynamicsCompressor();
      dynamics.threshold.value = compressor.threshold;
      dynamics.knee.value = compressor.knee;
      dynamics.ratio.value = compressor.ratio;
      dynamics.attack.value = compressor.attack;
      dynamics.release.value = compressor.release;
      const analyser = audio.createAnalyser();
      source.connect(dynamics);
      dynamics.connect(analyser);
      analyser.connect(audio.destination);
      source.start(0);

      const frequency = new Float32Array(analyser.frequencyBinCount);
      const timeDomain = new Float32Array(analyser.fftSize);
      const byteFrequency = new Uint8Array(analyser.frequencyBinCount);
      const read = () => {
        analyser.getFloatFrequencyData(frequency);
        analyser.getFloatTimeDomainData(timeDomain);
        analyser.getByteFrequencyData(byteFrequency);
      };
      let readAt: AnalyserExtra['readAt'] = 'after-render';
      if (typeof audio.suspend === 'function') {
        readAt = 'suspend';
        audio.suspend(SUSPEND_FRAME / SAMPLE_RATE).then(
          () => {
            read();
            return audio.resume();
          },
          () => undefined,
        );
      }
      return async () => {
        if (readAt === 'after-render') read();
        const frequencyStats = sampleStats(frequency);
        let frequencyFiniteSum = 0;
        for (const value of frequency) if (Number.isFinite(value)) frequencyFiniteSum += value;
        let byteFrequencySum = 0;
        for (const value of byteFrequency) byteFrequencySum += value;
        const frequencyBlob = await emitBlob(ctx, MEDIA_TYPE.f32le, float32LE(frequency));
        const timeBlob = await emitBlob(ctx, MEDIA_TYPE.f32le, float32LE(timeDomain));
        return {
          readAt,
          fftSize: analyser.fftSize,
          frequencyBinCount: analyser.frequencyBinCount,
          frequencySha256: frequencyBlob.sha256,
          frequencyFiniteSum: jsNumber(frequencyFiniteSum),
          frequencyNonFinite: frequencyStats.nonFinite,
          timeDomainSha256: timeBlob.sha256,
          timeDomainSum: sampleStats(timeDomain).sum,
          byteFrequencySum,
          compressorReduction: compressorReduction(dynamics),
        };
      };
    },
  },
];

async function renderVariant(
  ctx: CollectContext,
  Offline: OfflineAudioContextCtor,
  spec: VariantSpec,
): Promise<OfflineVariant> {
  try {
    const audio = new Offline(spec.channels, LENGTH, SAMPLE_RATE);
    const readExtra = spec.build(audio, ctx);
    // A render that never completes (a stuck suspend/resume, a starved audio thread) fails this
    // variant only; the others still run within the collector's budget.
    const buffer = await within(renderOffline(audio), VARIANT_TIMEOUT_MS, null, ctx.signal);
    if (!buffer) {
      throw Object.assign(
        new Error(`${spec.name} did not render within ${VARIANT_TIMEOUT_MS} ms`),
        {
          name: 'TimeoutError',
        },
      );
    }
    return {
      name: spec.name,
      error: null,
      sampleRate: buffer.sampleRate,
      length: buffer.length,
      channels: await channelEvidence(ctx, buffer),
      extra: readExtra ? await readExtra() : null,
    };
  } catch (error) {
    return {
      name: spec.name,
      error: errorOf(error),
      sampleRate: null,
      length: null,
      channels: [],
      extra: null,
    };
  }
}

const param = (value: unknown): ParamTriple | null => {
  if (typeof value !== 'object' || value === null) return null;
  return [
    jsNumber(readProp(value, 'defaultValue')),
    jsNumber(readProp(value, 'minValue')),
    jsNumber(readProp(value, 'maxValue')),
  ];
};

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function nodeDefaults(Offline: OfflineAudioContextCtor): NodeDefaults | null {
  try {
    const audio = new Offline(1, 128, SAMPLE_RATE);
    const analyser = audio.createAnalyser();
    const biquad = audio.createBiquadFilter();
    const compressor = audio.createDynamicsCompressor();
    const source = audio.createOscillator();
    const panner = audio.createPanner();
    return {
      analyser: {
        fftSize: jsNumber(analyser.fftSize),
        frequencyBinCount: jsNumber(analyser.frequencyBinCount),
        minDecibels: jsNumber(analyser.minDecibels),
        maxDecibels: jsNumber(analyser.maxDecibels),
        smoothingTimeConstant: jsNumber(analyser.smoothingTimeConstant),
        channelCount: jsNumber(analyser.channelCount),
        channelCountMode: text(analyser.channelCountMode),
        channelInterpretation: text(analyser.channelInterpretation),
      },
      biquad: {
        type: text(biquad.type),
        frequency: param(biquad.frequency),
        detune: param(biquad.detune),
        Q: param(biquad.Q),
        gain: param(biquad.gain),
      },
      compressor: {
        threshold: param(compressor.threshold),
        knee: param(compressor.knee),
        ratio: param(compressor.ratio),
        attack: param(compressor.attack),
        release: param(compressor.release),
        reduction: compressorReduction(compressor),
      },
      oscillator: {
        type: text(source.type),
        frequency: param(source.frequency),
        detune: param(source.detune),
      },
      gain: param(audio.createGain().gain),
      delayTime: param(audio.createDelay().delayTime),
      panner: {
        panningModel: text(panner.panningModel),
        distanceModel: text(panner.distanceModel),
        refDistance: jsNumber(panner.refDistance),
        maxDistance: jsNumber(panner.maxDistance),
        rolloffFactor: jsNumber(panner.rolloffFactor),
        coneInnerAngle: jsNumber(panner.coneInnerAngle),
        coneOuterAngle: jsNumber(panner.coneOuterAngle),
        coneOuterGain: jsNumber(panner.coneOuterGain),
      },
      destinationMaxChannelCount: jsNumber(audio.destination.maxChannelCount),
    };
  } catch {
    return null;
  }
}

/** ThumbmarkJS 1.13.0 createAudioFingerprint, mirrored step by step (W9 adapter input). */
async function thumbmarkVariant(
  ctx: CollectContext,
  Offline: OfflineAudioContextCtor,
): Promise<ThumbmarkAudioVariant> {
  try {
    const { context, oscillatorFrequency, compressor } = OFFLINE_VARIANTS_PARAMS.thumbmark;
    const audio = new Offline(context.channels, context.length, context.sampleRate);
    const bufferSource = audio.createBufferSource();
    const source = audio.createOscillator();
    source.frequency.value = oscillatorFrequency;
    const dynamics = audio.createDynamicsCompressor();
    dynamics.threshold.value = compressor.threshold;
    dynamics.knee.value = compressor.knee;
    dynamics.ratio.value = compressor.ratio;
    dynamics.attack.value = compressor.attack;
    dynamics.release.value = compressor.release;
    source.connect(dynamics);
    dynamics.connect(audio.destination);
    source.start();
    const destinationMaxChannelCount = jsNumber(audio.destination.maxChannelCount);
    const mode: unknown = bufferSource.channelCountMode;
    const buffer = await within(renderOffline(audio), VARIANT_TIMEOUT_MS, null, ctx.signal);
    if (!buffer) {
      throw Object.assign(new Error(`thumbmark did not render within ${VARIANT_TIMEOUT_MS} ms`), {
        name: 'TimeoutError',
      });
    }
    const samples = buffer.getChannelData(0);
    let sumAbs = 0;
    for (let i = 0; i < samples.length; i++) sumAbs += Math.abs(samples[i] as number);
    const pcm = await emitBlob(ctx, MEDIA_TYPE.pcmF32le, float32LE(samples));
    return {
      name: 'thumbmark',
      error: null,
      sampleRate: buffer.sampleRate,
      length: buffer.length,
      sumAbs: jsNumber(sumAbs),
      pcmSha256: pcm.sha256,
      destinationMaxChannelCount,
      bufferSourceChannelCountMode: typeof mode === 'string' ? mode : null,
    };
  } catch (error) {
    return {
      name: 'thumbmark',
      error: errorOf(error),
      sampleRate: null,
      length: null,
      sumAbs: null,
      pcmSha256: null,
      destinationMaxChannelCount: null,
      bufferSourceChannelCountMode: null,
    };
  }
}

/** Registry `params` of audio.offline.variants (compared with the entry by the registry test). */
export const OFFLINE_VARIANTS_PARAMS = Object.freeze({
  context: { channels: 1, length: LENGTH, sampleRate: SAMPLE_RATE },
  // The name of the graph set: v2 has panner-equalpower where v1 had panner-hrtf.
  graphs: 'audio-variants-v2',
  variants: [...OFFLINE_VARIANTS.map((spec) => spec.name), 'thumbmark'],
  suspendFrame: SUSPEND_FRAME,
  variantTimeoutMs: VARIANT_TIMEOUT_MS,
  thumbmark: {
    context: { channels: 1, length: 5000, sampleRate: 44100 },
    oscillatorFrequency: 1000,
    compressor: { threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.2 },
  },
});

export const offlineVariantsCollector: ParamCollector<OfflineVariantsRaw> = {
  id: 'audio.offline.variants',
  // 2: panner-equalpower replaces panner-hrtf.
  version: 2,
  tier: 'T1',
  stability: 'S',
  cost: 'medium',
  contexts: ['window'],
  timeoutMs: EVENT_LOOP_TIMEOUT_MS,
  repeat: 2,
  params: OFFLINE_VARIANTS_PARAMS,
  supports: (env) => offlineAudioContextOf(env.global) !== null,
  async collect(ctx) {
    const Offline = offlineAudioContextOf(ctx.env.global);
    if (!Offline) throw new Error('OfflineAudioContext is not available');
    // Every graph is built and starts rendering in this task, and the run waits for all of them
    // together. One after another, a run needed main-thread turns per variant (render, blobs),
    // so collectors running at the same time (fonts, WebGL and canvas in a cold Firefox)
    // stretched it past its timeout. Offline rendering is deterministic per context: rendering
    // the graphs together changes no sample, and results keep the variant order.
    const variants: (OfflineVariant | ThumbmarkAudioVariant)[] = await Promise.all([
      ...OFFLINE_VARIANTS.map((spec) => renderVariant(ctx, Offline, spec)),
      thumbmarkVariant(ctx, Offline),
    ]);
    return { variants, nodeDefaults: nodeDefaults(Offline) };
  },
};
