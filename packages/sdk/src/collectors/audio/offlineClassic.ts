import type { Collector } from '../../core/types.js';
import { emitBlob, float32LE, MEDIA_TYPE } from '../_shared/blob.js';
import { finiteOrNull } from '../_shared/util.js';
import { compressorReduction, offlineAudioContextOf, renderOffline } from './context.js';

/**
 * Registry `params` of audio.offline.compressor. The graph is the classic audio fingerprint
 * (FingerprintJS, MIT; the 2021 diversity study's "DC" vector): it never touches the output device.
 */
export const OFFLINE_COMPRESSOR_PARAMS = Object.freeze({
  context: { channels: 1, length: 5000, sampleRate: 44100 },
  oscillator: { type: 'triangle', frequency: 10000 },
  compressor: { threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25 },
  sumRange: [4500, 5000],
} as const);

/** Raw value of audio.offline.compressor (catalog A1). The full buffer travels as the `pcm` blob. */
export interface OfflineCompressorRaw {
  /** Sum of absolute sample values over `sumRange`; `null` if it is not finite. */
  readonly sumAbs: number | null;
  readonly sampleRate: number;
  readonly length: number;
  /** `DynamicsCompressorNode.reduction` after rendering, in dB. */
  readonly compressorReduction: number | null;
}

export const offlineCompressorCollector: Collector<OfflineCompressorRaw> = {
  id: 'audio.offline.compressor',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'medium',
  contexts: ['window'],
  timeoutMs: 2000,
  repeat: 2,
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
      sumAbs += Math.abs(samples[i] ?? 0);
    }
    await emitBlob(ctx, MEDIA_TYPE.pcmF32le, float32LE(samples));
    return {
      sumAbs: finiteOrNull(sumAbs),
      sampleRate: buffer.sampleRate,
      length: buffer.length,
      compressorReduction: compressorReduction(dynamics),
    };
  },
};
