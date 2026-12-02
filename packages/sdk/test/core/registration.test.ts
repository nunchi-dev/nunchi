import { describe, expect, it } from 'vitest';
import {
  behaviorCollectors,
  collectors,
  consentCollectors,
  cssCollectors,
  engineCollectors,
  envCollectors,
  extCollectors,
  hardwareCollectors,
  storageCollectors,
} from '../../src/collectors/index.js';
import { inRegistryOrder, registryIndex } from '../../src/core/registry.js';
import type { Collector } from '../../src/core/types.js';
import { type Category, SIGNAL_IDS, SIGNALS } from '../../src/generated/signals.js';

/** Category array → registry category its collectors must belong to. */
const CATEGORY_ARRAYS: ReadonlyArray<readonly [string, readonly Collector[], Category]> = [
  ['envCollectors', envCollectors, 'env'],
  ['cssCollectors', cssCollectors, 'css'],
  ['engineCollectors', engineCollectors, 'engine'],
  ['hardwareCollectors', hardwareCollectors, 'hardware'],
  ['consentCollectors', consentCollectors, 'hardware'],
  ['storageCollectors', storageCollectors, 'storage'],
  ['extCollectors', extCollectors, 'ext'],
  ['behaviorCollectors', behaviorCollectors, 'behavior'],
];

describe('collector registration', () => {
  it('merges the category arrays in registry order', () => {
    const indexes = collectors.map((c) => registryIndex(c.id));
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
  });

  it('registers every collector exactly once', () => {
    const ids = collectors.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const [name, list] of CATEGORY_ARRAYS) {
      for (const collector of list) expect(ids, `${name}: ${collector.id}`).toContain(collector.id);
    }
  });

  it('keeps each category array to its own registry category', () => {
    for (const [name, list, category] of CATEGORY_ARRAYS) {
      for (const collector of list) {
        expect(SIGNALS[collector.id].category, `${name}: ${collector.id}`).toBe(category);
      }
    }
  });

  it('keeps permission-gated collectors in consent/ and nowhere else', () => {
    for (const collector of collectors) {
      const gated = SIGNALS[collector.id].tier === 'T3';
      expect(consentCollectors.includes(collector), collector.id).toBe(
        gated && SIGNALS[collector.id].category === 'hardware',
      );
    }
  });

  it('sorts unknown ids after every registry id', () => {
    const known = SIGNAL_IDS[0];
    const fake = { id: 'zz.unknown' } as unknown as Collector;
    const sorted = inRegistryOrder([fake, { id: known } as unknown as Collector]);
    expect(sorted.map((c) => c.id)).toEqual([known, 'zz.unknown']);
  });
});
