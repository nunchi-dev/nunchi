import { describe, expect, it } from 'vitest';
import { AUDIO_TYPES, audioCodecsCollector } from '../../../src/collectors/audio/codecs.js';
import { speechVoicesCollector } from '../../../src/collectors/audio/voices.js';
import { stableStringify } from '../../../src/core/stable.js';
import { testContext } from '../_shared/context.js';

const voice = (name: string, lang: string, isDefault = false) => ({
  name,
  lang,
  localService: true,
  default: isDefault,
  voiceURI: `urn:${name}`,
});

/** A synthesis fake whose first list is empty; voices arrive with `voiceschanged` after a delay. */
function lazySynthesis(fireAfterMs: number | null) {
  let voices: unknown[] = [];
  const listeners = new Set<() => void>();
  if (fireAfterMs !== null) {
    setTimeout(() => {
      voices = [voice('Google 한국의', 'ko-KR')];
      for (const listener of listeners) listener();
    }, fireAfterMs);
  }
  return {
    listeners,
    synth: {
      getVoices: () => voices,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    },
  };
}

describe('audio.speech-voices (A6)', () => {
  it('returns voices in reported order without waiting when they are ready', async () => {
    const synth = {
      getVoices: () => [voice('Heami', 'ko-KR', true), voice('Zira', 'en-US')],
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    const raw = await speechVoicesCollector.collect(testContext({ speechSynthesis: synth }));
    expect(raw.voices.map((v) => v.name)).toEqual(['Heami', 'Zira']);
    expect(raw.voices[0]).toEqual({
      name: 'Heami',
      lang: 'ko-KR',
      localService: true,
      default: true,
      voiceURI: 'urn:Heami',
    });
  });

  it('waits for voiceschanged when the first list is empty (Chromium) and unsubscribes', async () => {
    const { synth, listeners } = lazySynthesis(5);
    const raw = await speechVoicesCollector.collect(testContext({ speechSynthesis: synth }));
    expect(raw.voices.map((v) => v.lang)).toEqual(['ko-KR']);
    expect(listeners.size).toBe(0);
  });

  it('keeps wall-clock timing out of the raw record (emulator class, review sdk-audio-1)', async () => {
    // The same environment answering after 2 ms and after 40 ms must give the identical record:
    // golden fixtures of `repro: emulator` signals are compared bit for bit.
    const fast = await speechVoicesCollector.collect(
      testContext({ speechSynthesis: lazySynthesis(2).synth }),
    );
    const slow = await speechVoicesCollector.collect(
      testContext({ speechSynthesis: lazySynthesis(40).synth }),
    );
    expect(stableStringify(slow)).toBe(stableStringify(fast));
    expect(Object.keys(fast)).toEqual(['voices']);
  });

  it('reads the list once the wait ends without an event, and records nothing about the wait', async () => {
    const { synth, listeners } = lazySynthesis(null);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 5);
    const raw = await speechVoicesCollector.collect(
      testContext({ speechSynthesis: synth }, { signal: controller.signal }),
    );
    expect(raw).toEqual({ voices: [] });
    expect(listeners.size).toBe(0);
  });
});

describe('audio.codecs (A7)', () => {
  it('probes canPlayType, MSE and Media Capabilities and keeps per-query errors', async () => {
    const element = {
      canPlayType: (type: string) => (type.includes('opus') ? 'probably' : ''),
    };
    const global = {
      document: { createElement: (tag: string) => (tag === 'audio' ? element : null) },
      MediaSource: { isTypeSupported: (type: string) => type.startsWith('audio/webm') },
      navigator: {
        mediaCapabilities: {
          decodingInfo: async (config: { audio: { contentType: string } }) => {
            if (config.audio.contentType.includes('ac-4')) throw new TypeError('bad config');
            return { supported: true, smooth: true, powerEfficient: false };
          },
        },
      },
    };
    const raw = await audioCodecsCollector.collect(testContext(global));
    expect(Object.keys(raw.canPlayType ?? {})).toEqual(AUDIO_TYPES);
    expect(raw.canPlayType?.['audio/webm; codecs="opus"']).toBe('probably');
    expect(raw.canPlayType?.['audio/flac']).toBe('');
    expect(raw.mediaSource?.['audio/webm; codecs="vorbis"']).toBe(true);
    expect(raw.managedMediaSource).toBeNull();
    const ac4 = raw.decodingInfo?.find((result) => result.label === 'ac4-6ch-spatial');
    expect(ac4).toEqual({
      label: 'ac4-6ch-spatial',
      supported: null,
      smooth: null,
      powerEfficient: null,
      error: { name: 'TypeError', message: 'bad config' },
    });
    expect(raw.decodingInfo?.find((r) => r.label === 'eac3-6ch-spatial')?.supported).toBe(true);
  });

  it('records missing APIs as null instead of failing', async () => {
    const raw = await audioCodecsCollector.collect(testContext({}));
    expect(raw).toEqual({
      canPlayType: null,
      mediaSource: null,
      managedMediaSource: null,
      decodingInfo: null,
    });
  });
});
