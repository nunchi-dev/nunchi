import { describe, expect, it } from 'vitest';
import { AUDIO_TYPES, audioCodecsCollector } from '../../../src/collectors/audio/codecs.js';
import { speechVoicesCollector } from '../../../src/collectors/audio/voices.js';
import { testContext } from '../_shared/context.js';

const voice = (name: string, lang: string, isDefault = false) => ({
  name,
  lang,
  localService: true,
  default: isDefault,
  voiceURI: `urn:${name}`,
});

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
    expect(raw.waitedForVoicesChanged).toBe(false);
  });

  it('waits for voiceschanged when the first list is empty (Chromium) and unsubscribes', async () => {
    let voices: unknown[] = [];
    const listeners = new Set<() => void>();
    const synth = {
      getVoices: () => voices,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    };
    setTimeout(() => {
      voices = [voice('Google 한국의', 'ko-KR')];
      for (const listener of listeners) listener();
    }, 5);
    const raw = await speechVoicesCollector.collect(testContext({ speechSynthesis: synth }));
    expect(raw.voices.map((v) => v.lang)).toEqual(['ko-KR']);
    expect(raw).toMatchObject({ waitedForVoicesChanged: true, voicesChangedFired: true });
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
