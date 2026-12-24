import { expect, it } from 'vitest';
import type { Collector } from '../../../src/core/types.js';
import { SIGNALS } from '../../../src/generated/signals.js';

/**
 * Checks track W2 collectors against registry/signals.yaml. Collectors must be `implemented`;
 * those listed in `research` (T4: registered, but run only in research mode) or `planned`
 * (exported, but not registered) keep that status.
 */
export function registryMetadataSuite(
  collectors: readonly Collector[],
  catalogRefs: readonly string[],
  research: readonly string[] = [],
  planned: readonly string[] = [],
): void {
  it('covers exactly the expected catalog items', () => {
    expect(collectors.map((c) => SIGNALS[c.id].catalogRef).sort()).toEqual([...catalogRefs].sort());
  });

  it.each(collectors.map((collector) => [collector.id, collector] as const))(
    '%s matches its registry entry',
    (id, collector) => {
      const meta = SIGNALS[id];
      const status = research.includes(id)
        ? 'research'
        : planned.includes(id)
          ? 'planned'
          : 'implemented';
      expect(meta.status).toBe(status);
      expect(collector.version).toBe(meta.version);
      expect(collector.tier).toBe(meta.tier);
      expect(collector.stability).toBe(meta.stability);
      expect(collector.cost).toBe(meta.cost);
      expect([...collector.contexts].sort()).toEqual(
        meta.contexts.filter((c) => c !== 'css' && c !== 'server').sort(),
      );
      expect(collector.timeoutMs).toBeGreaterThan(0);
    },
  );
}
