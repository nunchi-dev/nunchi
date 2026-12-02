import { describe, expect, it } from 'vitest';
import { collectors } from '../src/collectors/index.js';
import { SIGNAL_IDS, SIGNALS } from '../src/generated/signals.js';

describe('registry consistency', () => {
  it('covers all 80 catalog items with unique ids', () => {
    expect(SIGNAL_IDS).toHaveLength(80);
    expect(new Set(SIGNAL_IDS).size).toBe(80);
  });

  it('keeps every implemented collector in sync with registry/signals.yaml', () => {
    for (const collector of collectors) {
      const meta = SIGNALS[collector.id];
      expect(meta.status, collector.id).toBe('implemented');
      expect(collector.version, collector.id).toBe(meta.version);
      expect(collector.tier, collector.id).toBe(meta.tier);
      expect(collector.stability, collector.id).toBe(meta.stability);
      expect(collector.cost, collector.id).toBe(meta.cost);
      expect([...collector.contexts].sort(), collector.id).toEqual(
        meta.contexts.filter((c) => c !== 'css' && c !== 'server').sort(),
      );
    }
  });

  it('marks a signal implemented only when a collector exists for it', () => {
    const implemented = SIGNAL_IDS.filter(
      (id) => SIGNALS[id].status === 'implemented' && !SIGNALS[id].contexts.includes('server'),
    );
    expect(implemented.sort()).toEqual(collectors.map((c) => c.id).sort());
  });
});
