import { describe, expect, it } from 'vitest';
import { EVENT_LOOP_TIMEOUT_MS } from '../../../src/collectors/_shared/util.js';
import { mediaCollectors } from '../../../src/collectors/media/index.js';
import { networkCollectors } from '../../../src/collectors/network/index.js';
import { registryMetadataSuite } from '../_shared/registry.js';

describe('media and network collectors match the registry', () => {
  // media.ice stays planned until W4's STUN endpoint exists (its client half is ready).
  registryMetadataSuite(
    [...mediaCollectors, ...networkCollectors],
    ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'],
    [],
    ['media.ice'],
  );

  it('lets the T1 media collectors that wait on the event loop outlast the others', () => {
    // Media queries, codec support checks and offers settle in later tasks, each behind the
    // main-thread work of every other T1 collector of the run (EVENT_LOOP_TIMEOUT_MS).
    const waiting = ['media.sdp', 'media.video-codecs', 'media.webcodecs'];
    for (const id of waiting) {
      const collector = mediaCollectors.find((c) => c.id === id);
      expect(collector?.tier, id).toBe('T1');
      expect(collector?.timeoutMs, id).toBeGreaterThanOrEqual(EVENT_LOOP_TIMEOUT_MS);
    }
  });
});
