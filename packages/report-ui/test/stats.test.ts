import { readFileSync } from 'node:fs';
import { SIGNALS } from '@nunchi/sdk';
import Ajv2020Module from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { collisionBits, oneIn } from '../src/data/model.js';
import {
  countValues,
  entropyBits,
  shareUnique,
  simpsonIndex,
  singleMeasurementRemoval,
} from '../src/mock/metrics.js';
import { createRng, hashHex, zipf } from '../src/mock/rng.js';
import {
  MIN_COUNT,
  SAMPLE_SIGNALS,
  SAMPLE_SIZES,
  syntheticAnomalies,
  syntheticStats,
} from '../src/mock/synthetic.js';

type Interop<T> = T & { readonly default?: T };
const Ajv2020 = (Ajv2020Module as Interop<typeof Ajv2020Module>).default ?? Ajv2020Module;
const addFormats =
  (addFormatsModule as Interop<typeof addFormatsModule>).default ?? addFormatsModule;
const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
addFormats(ajv);
const schema = JSON.parse(
  readFileSync(new URL('../src/data/report-stats.schema.json', import.meta.url), 'utf8'),
) as object;
const validateStats = ajv.compile(schema);
const validatePage = ajv.compile({ $ref: 'urn:nunchi:schema:report-stats:1#/$defs/anomalyPage' });

const stats = syntheticStats({ seed: 1 });

describe('reference metrics', () => {
  it('uses the unbiased Simpson estimator Σn(n−1)/N(N−1)', () => {
    // Counts 3, 1, 1: (3·2 + 0 + 0) / (5·4) = 0.3
    expect(simpsonIndex([3, 1, 1])).toBeCloseTo(0.3, 12);
    expect(simpsonIndex([1, 1, 1, 1])).toBe(0);
    expect(simpsonIndex([4])).toBe(1);
    expect(simpsonIndex([1])).toBe(0);
    expect(oneIn(0.3)).toBeCloseTo(10 / 3, 12);
    expect(collisionBits(0.25)).toBe(2);
  });

  it('computes entropy and the unique share', () => {
    expect(entropyBits([1, 1, 1, 1])).toBe(2);
    expect(entropyBits([8])).toBe(0);
    expect(shareUnique([3, 1, 1])).toBeCloseTo(0.4, 12);
    expect([...countValues(['a', 'b', 'a'])]).toEqual([
      ['a', 2],
      ['b', 1],
    ]);
  });

  it('counts the unique rows that a removed column makes indistinguishable', () => {
    const rows = [
      ['x', '1'],
      ['x', '2'],
      ['y', '1'],
      ['y', '1'],
    ];
    // Unique on both columns: rows 0 and 1. Without column 1 both become "x" twice.
    expect(singleMeasurementRemoval(rows, 1)).toBe(1);
    // Without column 0, row 0 ("1") joins rows 2 and 3, row 1 ("2") stays unique.
    expect(singleMeasurementRemoval(rows, 0)).toBe(0.5);
    expect(singleMeasurementRemoval([['a'], ['a']], 0)).toBe(0);
  });
});

describe('rng', () => {
  it('draws Zipf ranks with the most weight on rank 0', () => {
    const draw = zipf(10, 1.5);
    const rng = createRng(3);
    const counts = countValues(Array.from({ length: 2000 }, () => draw(rng)));
    expect(Math.max(...counts.keys())).toBeLessThan(10);
    expect(counts.get(0)).toBeGreaterThan(counts.get(1) ?? 0);
  });

  it('spreads hash labels', () => {
    expect(hashHex('a')).not.toBe(hashHex('b'));
    expect(hashHex('font 1').slice(0, 2)).not.toBe(hashHex('font 2').slice(0, 2));
    expect(hashHex('x', 12)).toHaveLength(12);
  });
});

describe('synthetic statistics', () => {
  it('validate against the report-stats schema draft', () => {
    expect(validateStats(stats), JSON.stringify(validateStats.errors, null, 2)).toBe(true);
  });

  it('cover every cohort and signal, with registry ids', () => {
    expect(stats.cohorts.map((c) => c.os)).toEqual(Object.keys(SAMPLE_SIZES));
    expect(stats.signals.map((s) => s.signal)).toEqual(SAMPLE_SIGNALS);
    for (const s of stats.signals) {
      expect(SIGNALS).toHaveProperty(s.signal);
      expect(s.byOs).toHaveLength(stats.cohorts.length);
    }
  });

  it('only list values seen at least minCount times and fold the rest', () => {
    expect(stats.minCount).toBe(MIN_COUNT);
    for (const s of stats.signals)
      for (const entry of s.byOs) {
        const listed = entry.topValues.reduce((sum, v) => sum + v.count, 0);
        for (const v of entry.topValues) expect(v.count).toBeGreaterThanOrEqual(stats.minCount);
        expect(listed + entry.otherCount).toBe(entry.sampleSize);
        expect(entry.sampleSize).toBeLessThanOrEqual(SAMPLE_SIZES[entry.os]);
      }
  });

  it('show that entropy does not predict single-measurement removal', () => {
    const windows = stats.signals.map((s) => ({ id: s.signal, ...s.byOs[0] }));
    const bySmr = [...windows].sort((a, b) => (b.smr ?? 0) - (a.smr ?? 0)).map((s) => s.id);
    const byEntropy = [...windows]
      .sort((a, b) => (b.entropyBits ?? 0) - (a.entropyBits ?? 0))
      .map((s) => s.id);
    expect(bySmr[0]).not.toBe(byEntropy[0]);
    const canvas = windows.find((s) => s.id === 'render.canvas2d');
    expect(canvas?.entropyBits).toBeGreaterThan(5);
    expect(canvas?.smr).toBeLessThan(0.01);
  });

  it('are deterministic per seed', () => {
    expect(syntheticStats({ seed: 1, sizes: { windows: 300 } }).cohorts[0]).toEqual(
      syntheticStats({ seed: 1, sizes: { windows: 300 } }).cohorts[0],
    );
    expect(syntheticStats({ seed: 2, sizes: { windows: 300 } }).cohorts[0]).not.toEqual(
      syntheticStats({ seed: 1, sizes: { windows: 300 } }).cohorts[0],
    );
  });

  it('produce schema-valid anomalies, newest first, without addresses', () => {
    const items = syntheticAnomalies(stats, 50);
    expect(validatePage({ items, next: null }), JSON.stringify(validatePage.errors)).toBe(true);
    const times = items.map((a) => a.observedAt);
    expect(times).toEqual([...times].sort().reverse());
    const text = JSON.stringify(items);
    expect(text).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    for (const a of items) for (const id of a.signals) expect(SIGNALS).toHaveProperty(id);
  });
});
