import { describe, expect, it } from 'vitest';
import { audioCollectors, audioDecodeCollector } from '../../../src/collectors/audio/index.js';
import { registryMetadataSuite } from '../_shared/registry.js';

describe('audio collectors match the registry', () => {
  registryMetadataSuite(
    [...audioCollectors, audioDecodeCollector],
    ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7'],
    ['audio.decode'],
  );

  it('keeps every audio collector on the window and the AliExpress replica in research tier', () => {
    for (const collector of [...audioCollectors, audioDecodeCollector]) {
      expect(collector.contexts, collector.id).toEqual(['window']);
    }
    expect(audioCollectors.find((c) => c.id === 'audio.live.fft')?.tier).toBe('T4');
  });
});
