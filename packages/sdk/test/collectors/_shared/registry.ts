import { expect, it } from 'vitest';
import type { Collector } from '../../../src/core/types.js';
import { SIGNALS } from '../../../src/generated/signals.js';

/**
 * Checks track W2 collectors against registry/signals.yaml. Status is not checked: the registry
 * still marks these signals `planned` or `research` until docs/proposals/W2-contract.md lands;
 * then they join the top-level `collectors` list, whose registry test also checks status.
 */
export function registryMetadataSuite(
  collectors: readonly Collector[],
  catalogRefs: readonly string[],
): void {
  it('covers exactly the expected catalog items', () => {
    expect(collectors.map((c) => SIGNALS[c.id].catalogRef).sort()).toEqual([...catalogRefs].sort());
  });

  it.each(collectors.map((collector) => [collector.id, collector] as const))(
    '%s matches its registry entry',
    (id, collector) => {
      const meta = SIGNALS[id];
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
