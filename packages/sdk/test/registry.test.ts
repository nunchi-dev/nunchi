import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { collectors } from '../src/collectors/index.js';
import { SIGNAL_IDS, SIGNALS } from '../src/generated/signals.js';

interface RegistryEntry {
  readonly id: string;
  readonly timeoutMs?: number;
  readonly repeat?: number;
  readonly params?: unknown;
  readonly requires?: Record<string, unknown>;
}

const registry = parse(
  readFileSync(new URL('../../../registry/signals.yaml', import.meta.url), 'utf8'),
) as { signals: RegistryEntry[] };
const entries = new Map(registry.signals.map((entry) => [entry.id, entry]));

/** JSON form: drops undefined members and readonly-array wrappers. */
const json = (value: unknown) => JSON.parse(JSON.stringify(value ?? null)) as unknown;

describe('registry consistency', () => {
  it('covers all 80 catalog items with unique ids', () => {
    expect(SIGNAL_IDS).toHaveLength(80);
    expect(new Set(SIGNAL_IDS).size).toBe(80);
  });

  it('keeps every collector in sync with registry/signals.yaml', () => {
    for (const collector of collectors) {
      const meta = SIGNALS[collector.id];
      // T4 experiments keep the registry status `research` while their collector exists.
      const status = collector.tier === 'T4' ? ['implemented', 'research'] : ['implemented'];
      expect(status, collector.id).toContain(meta.status);
      expect(collector.version, collector.id).toBe(meta.version);
      expect(collector.tier, collector.id).toBe(meta.tier);
      expect(collector.stability, collector.id).toBe(meta.stability);
      expect(collector.cost, collector.id).toBe(meta.cost);
      expect([...collector.contexts].sort(), collector.id).toEqual(
        meta.contexts.filter((c) => c !== 'css' && c !== 'server').sort(),
      );
    }
  });

  it('declares the timeout, requirements, repeats and parameters the registry records', () => {
    for (const collector of collectors) {
      const entry = entries.get(collector.id);
      expect(entry, collector.id).toBeDefined();
      expect(entry?.timeoutMs, `${collector.id} timeoutMs`).toBe(collector.timeoutMs);
      expect(json(entry?.requires), `${collector.id} requires`).toEqual(json(collector.requires));
      expect(entry?.repeat ?? 1, `${collector.id} repeat`).toBe(collector.repeat ?? 1);
      // Collection parameters are part of the reproducibility contract (ADR 0002).
      expect(json(entry?.params), `${collector.id} params`).toEqual(json(collector.params));
    }
  });

  it('treats every emulator-class signal as a golden fixture and no statistical one', () => {
    for (const id of SIGNAL_IDS) {
      const meta = SIGNALS[id];
      if (meta.repro === 'emulator') expect(meta.goldenFixture, id).toBe(true);
      if (meta.repro === 'statistical') expect(meta.goldenFixture, id).toBe(false);
    }
  });

  it('gives every signal exactly one refresh rule', () => {
    for (const id of SIGNAL_IDS) {
      const { everySession, ttlDays } = SIGNALS[id].refresh;
      expect(everySession === (ttlDays === null), id).toBe(true);
    }
  });

  it('has a collector for every implemented browser-only signal', () => {
    const ids = new Set(collectors.map((c) => c.id));
    const missing = SIGNAL_IDS.filter(
      (id) =>
        SIGNALS[id].status === 'implemented' &&
        !SIGNALS[id].contexts.includes('server') &&
        !ids.has(id),
    );
    expect(missing).toEqual([]);
  });
});
