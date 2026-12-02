import { emitBlob, float32LE, MEDIA_TYPE } from '../_shared/blob.js';
import { encodeJs, type JsValue } from '../_shared/jsvalue.js';
import { EVENT_LOOP_TIMEOUT_MS, type ParamCollector } from '../_shared/util.js';
import { compressorReduction, offlineAudioContextOf, renderOffline } from './context.js';

/**
 * Registry `params` of audio.offline.compressor: the classic audio fingerprint graph, identical
 * to FingerprintJS 5.3.0 `getUnstableAudioFingerprint` (MIT) and the 2021 diversity study's "DC"
 * vector. It never touches the output device.
 */
export const OFFLINE_COMPRESSOR_PARAMS = Object.freeze({
  context: { channels: 1, length: 5000, sampleRate: 44100 },
  oscillator: { type: 'triangle', frequency: 10000 },
  compressor: { threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25 },
  sumRange: [4500, 5000],
} as const);

/** Raw value of audio.offline.compressor (catalog A1), version 2. */
export interface OfflineCompressorRaw {
  /**
   * `sumAbs += Math.abs(sample)` over samples 4500–4999 in order, exactly FingerprintJS's value
   * (jsvalue: tagged if it is not finite).
   */
  readonly sumAbs: JsValue;
  readonly sampleRate: number;
  readonly length: number;
  /** `DynamicsCompressorNode.reduction` after rendering, in dB. */
  readonly compressorReduction: JsValue;
  /** SHA-256 of the full rendered buffer, attached as float32 little-endian PCM. */
  readonly pcmSha256: string;
}

export const offlineCompressorCollector: ParamCollector<OfflineCompressorRaw> = {
  id: 'audio.offline.compressor',
  version: 2,
  tier: 'T1',
  stability: 'S',
  cost: 'medium',
  contexts: ['window'],
  timeoutMs: EVENT_LOOP_TIMEOUT_MS,
  repeat: 2,
  params: OFFLINE_COMPRESSOR_PARAMS,
  supports: (env) => offlineAudioContextOf(env.global) !== null,
  async collect(ctx) {
    const Offline = offlineAudioContextOf(ctx.env.global);
    if (!Offline) throw new Error('OfflineAudioContext is not available');
    const { context, oscillator, compressor, sumRange } = OFFLINE_COMPRESSOR_PARAMS;
    const audio = new Offline(context.channels, context.length, context.sampleRate);

    const source = audio.createOscillator();
    source.type = oscillator.type;
    source.frequency.value = oscillator.frequency;
    const dynamics = audio.createDynamicsCompressor();
    dynamics.threshold.value = compressor.threshold;
    dynamics.knee.value = compressor.knee;
    dynamics.ratio.value = compressor.ratio;
    dynamics.attack.value = compressor.attack;
    dynamics.release.value = compressor.release;
    source.connect(dynamics);
    dynamics.connect(audio.destination);
    source.start(0);

    const buffer = await renderOffline(audio);
    const samples = buffer.getChannelData(0);
    let sumAbs = 0;
    for (let i = sumRange[0]; i < Math.min(sumRange[1], samples.length); i++) {
      sumAbs += Math.abs(samples[i] as number);
    }
    const pcm = await emitBlob(ctx, MEDIA_TYPE.pcmF32le, float32LE(samples));
    return {
      sumAbs: encodeJs(sumAbs),
      sampleRate: buffer.sampleRate,
      length: buffer.length,
      compressorReduction: compressorReduction(dynamics),
      pcmSha256: pcm.sha256,
    };
  },
};
