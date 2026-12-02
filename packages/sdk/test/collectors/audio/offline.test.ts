import { describe, expect, it } from 'vitest';
import { decodeDataUrl } from '../../../src/collectors/_shared/blob.js';
import { sha256, toHex } from '../../../src/collectors/_shared/sha256.js';
import { renderOffline, sampleStats } from '../../../src/collectors/audio/context.js';
import { audioDecodeCollector } from '../../../src/collectors/audio/decode.js';
import { DECODE_CLIPS } from '../../../src/collectors/audio/decodeClips.js';
import {
  OFFLINE_COMPRESSOR_PARAMS,
  offlineCompressorCollector,
} from '../../../src/collectors/audio/offlineClassic.js';
import { fakeEnvironment } from '../../fake-env.js';
import { testContext } from '../_shared/context.js';
import {
  FakeAudioBuffer,
  type FakeCompressor,
  FakeOfflineAudioContext,
  type FakeOscillator,
  sampleAt,
} from './fake-audio.js';

describe('audio.offline.compressor (A1)', () => {
  it('renders the classic graph offline with the registry parameters', async () => {
    const ctx = testContext({ OfflineAudioContext: FakeOfflineAudioContext });
    const raw = await offlineCompressorCollector.collect(ctx);

    const audio = FakeOfflineAudioContext.last;
    expect([audio?.channels, audio?.length, audio?.sampleRate]).toEqual([1, 5000, 44100]);
    const [oscillator, compressor] = audio?.nodes ?? [];
    const osc = oscillator as FakeOscillator;
    const comp = compressor as FakeCompressor;
    expect([osc.type, osc.frequency.value]).toEqual(['triangle', 10000]);
    expect(
      [comp.threshold, comp.knee, comp.ratio, comp.attack, comp.release].map((p) => p.value),
    ).toEqual([-50, 40, 12, 0, 0.25]);
    expect(osc.connections).toEqual([comp]);
    expect(comp.connections).toEqual([audio?.destination]);

    let expected = 0;
    for (let i = 4500; i < 5000; i++) expected += Math.abs(sampleAt(i));
    expect(raw).toEqual({
      sumAbs: expected,
      sampleRate: 44100,
      length: 5000,
      compressorReduction: -4.25,
      pcmSha256: ctx.sunk[0]?.sha256,
    });
    expect(OFFLINE_COMPRESSOR_PARAMS.sumRange).toEqual([4500, 5000]);
  });

  it('delivers the whole buffer as a float32 little-endian PCM blob', async () => {
    const ctx = testContext({ OfflineAudioContext: FakeOfflineAudioContext });
    await offlineCompressorCollector.collect(ctx);
    expect(ctx.sunk).toHaveLength(1);
    const blob = ctx.sunk[0];
    expect(blob?.mediaType).toBe('application/vnd.nunchi.pcm-f32le');
    expect(blob?.bytes).toBe(5000 * 4);
    const view = new DataView(blob?.data.buffer ?? new ArrayBuffer(0));
    expect(view.getFloat32(4 * 4321, true)).toBe(sampleAt(4321));
    expect(blob?.sha256).toBe(toHex(sha256(blob?.data ?? new Uint8Array())));
  });

  it('falls back to webkitOfflineAudioContext and reports unsupported without either', () => {
    const env = (global: object) => fakeEnvironment(global);
    expect(offlineCompressorCollector.supports?.(env({}))).toBe(false);
    expect(
      offlineCompressorCollector.supports?.(
        env({ webkitOfflineAudioContext: FakeOfflineAudioContext }),
      ),
    ).toBe(true);
  });

  it('supports the legacy oncomplete rendering API', async () => {
    const context = {
      oncomplete: null as ((event: { renderedBuffer: unknown }) => void) | null,
      startRendering() {
        setTimeout(() => this.oncomplete?.({ renderedBuffer: 'buffer' }), 1);
        return undefined;
      },
    };
    expect(await renderOffline(context as unknown as OfflineAudioContext)).toBe('buffer');
  });
});

describe('sample statistics', () => {
  it('counts unique and non-finite samples and keeps sums out of JSON when not finite', () => {
    expect(sampleStats(Float32Array.from([0.5, -0.5, 0.5, 0]))).toEqual({
      sumAbs: 1.5,
      sum: 0.5,
      uniqueSamples: 3,
      nonFinite: 0,
    });
    const withNaN = sampleStats(Float32Array.from([1, Number.NaN]));
    expect(withNaN.sumAbs).toEqual({ $js: 'number', v: 'NaN' });
    expect(withNaN.nonFinite).toBe(1);
  });
});

describe('audio.decode (A3, research)', () => {
  it('embeds reference clips whose bytes match their pinned SHA-256', () => {
    expect(DECODE_CLIPS.map((clip) => clip.name)).toEqual([
      'mp3',
      'aac',
      'opus',
      'vorbis',
      'flac',
      'wav',
    ]);
    for (const clip of DECODE_CLIPS) {
      const bytes = decodeDataUrl(`data:${clip.mediaType};base64,${clip.base64}`)?.data;
      expect(toHex(sha256(bytes ?? new Uint8Array())), clip.name).toBe(clip.sha256);
    }
  });

  it('decodes every clip at its native rate and records per-clip failures', async () => {
    const rates: number[] = [];
    class DecodingContext {
      constructor(
        _channels: number,
        _length: number,
        readonly sampleRate: number,
      ) {
        rates.push(sampleRate);
      }
      decodeAudioData(data: ArrayBuffer): Promise<FakeAudioBuffer> {
        if (data.byteLength < 2000 && this.sampleRate === 48000) {
          return Promise.reject(new DOMException('Unable to decode', 'EncodingError'));
        }
        return Promise.resolve(new FakeAudioBuffer(1, 4410, this.sampleRate));
      }
    }
    const ctx = testContext({ OfflineAudioContext: DecodingContext });
    const raw = await audioDecodeCollector.collect(ctx);
    expect(rates).toEqual(DECODE_CLIPS.map((clip) => clip.sampleRate));
    const opus = raw.clips.find((clip) => clip.name === 'opus');
    expect(opus?.error).toEqual({ name: 'EncodingError', message: 'Unable to decode' });
    const mp3 = raw.clips.find((clip) => clip.name === 'mp3');
    expect(mp3?.channels[0]?.pcmSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(ctx.sunk).toHaveLength(DECODE_CLIPS.length - 1);
  });
});
