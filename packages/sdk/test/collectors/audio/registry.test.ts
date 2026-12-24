import { describe, expect, it } from 'vitest';
import { EVENT_LOOP_TIMEOUT_MS } from '../../../src/collectors/_shared/util.js';
import { audioCollectors, audioDecodeCollector } from '../../../src/collectors/audio/index.js';
import { registryMetadataSuite } from '../_shared/registry.js';

describe('audio collectors match the registry', () => {
  registryMetadataSuite(
    [...audioCollectors, audioDecodeCollector],
    ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8'],
    ['audio.decode'],
  );

  it('keeps every audio collector on the window and the AliExpress replica in research tier', () => {
    for (const collector of [...audioCollectors, audioDecodeCollector]) {
      expect(collector.contexts, collector.id).toEqual(['window']);
    }
    expect(audioCollectors.find((c) => c.id === 'audio.live.fft')?.tier).toBe('T4');
  });

  it('lets every T1 audio collector wait out the main-thread work of the others', () => {
    // Each one waits on the event loop (a render, a decode, a media query, voiceschanged) while
    // every other T1 collector runs on the same main thread; 1.5–3 s cut healthy runs in a cold
    // Firefox, where the whole T1 set keeps that thread busy for 3–8 s.
    const t1 = [...audioCollectors, audioDecodeCollector].filter((c) => c.tier === 'T1');
    expect(t1.map((c) => c.id).sort()).toEqual([
      'audio.codecs',
      'audio.decode',
      'audio.offline.compressor',
      'audio.offline.variants',
      'audio.speech-voices',
    ]);
    for (const collector of t1) {
      expect(collector.timeoutMs, collector.id).toBeGreaterThanOrEqual(EVENT_LOOP_TIMEOUT_MS);
    }
  });
});
