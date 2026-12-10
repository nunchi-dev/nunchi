import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runKey, stableStringify } from '../../src/core/stable.js';

// Review finding contracts-bundle-6: stableStringify rebuilt a sorted object and called
// JSON.stringify, which lists array-index member names ("9", "10", "3379") first and in numeric
// order, so it was not canonical JSON (RFC 8785).

describe('stableStringify (canonical JSON, RFC 8785)', () => {
  it('sorts member names as strings by UTF-16 code units, array indices included', () => {
    const value = { '0': 5, '9': 4, '10': 3, '3379': 2, '7936': 'VENDOR', '34076': 1, '01': 6 };
    expect(stableStringify(value)).toBe(
      '{"0":5,"01":6,"10":3,"3379":2,"34076":1,"7936":"VENDOR","9":4}',
    );
    expect(stableStringify({ '😀': 8, '｡': 7, é: 6, b: 1, A: 4, '': 5 })).toBe(
      '{"":5,"A":4,"b":1,"é":6,"😀":8,"｡":7}',
    );
  });

  it('writes numbers in the shortest round-trip form and keeps array order', () => {
    expect(stableStringify([-0, 1e21, 1e-7, 0.1, { z: [3, 2, 1], a: null }])).toBe(
      '[0,1e+21,1e-7,0.1,{"a":null,"z":[3,2,1]}]',
    );
  });

  it('refuses what canonical JSON cannot hold', () => {
    for (const value of ['\ud800', { '\udc00': 1 }, ['\udc00\ud800'], '\ud83dA']) {
      expect(() => stableStringify(value)).toThrow(TypeError);
    }
    expect(() => stableStringify(Number.NaN)).toThrow(TypeError);
    expect(() => stableStringify({ a: 1n })).toThrow(TypeError);
  });

  it('leaves undefined members out and honours toJSON, as JSON.stringify does', () => {
    expect(stableStringify({ b: undefined, a: [undefined], d: new Date(0) })).toBe(
      '{"a":[null],"d":"1970-01-01T00:00:00.000Z"}',
    );
  });
});

describe('runKey', () => {
  it('compares raw values that canonical JSON cannot hold, without throwing', () => {
    const raw = { b: Number.NaN, a: '\ud800', c: new Float32Array([1.5]), d: 2n };
    expect(runKey(raw)).toBe(runKey({ ...raw }));
    expect(runKey({ v: Number.NaN })).not.toBe(runKey({ v: null }));
    expect(runKey({ v: '\ud800' })).not.toBe(runKey({ v: '\ud801' }));
    expect(runKey({ '9': 1, '10': 2 })).toBe('{"10":2,"9":1}');
    // Review finding sdk-core-r2-5: a collector may resolve undefined.
    expect(runKey(undefined)).toBe('"#undefined"');
    expect(runKey([undefined, () => 1])).toBe('["#undefined","#function"]');
  });
});

// The shared vectors of the canonical JSON writers (W3's Go, W5's Python, this SDK). They come
// with the evidence bundle contract (#32); until it is merged here the test is skipped.
const VECTORS = new URL(
  '../../../../schemas/examples/canonical-json.vectors.json',
  import.meta.url,
);

interface Vectors {
  readonly vectors: Array<{
    name: string;
    input?: unknown;
    json?: string;
    canonical: string;
    sha256?: string;
  }>;
  readonly invalid: Array<{ name: string; json: string }>;
}

describe.skipIf(!existsSync(VECTORS))('shared canonical JSON vectors', () => {
  const shared = existsSync(VECTORS)
    ? (JSON.parse(readFileSync(VECTORS, 'utf8')) as Vectors)
    : { vectors: [], invalid: [] };

  it.each(shared.vectors)('$name', (vector) => {
    const value = vector.json !== undefined ? JSON.parse(vector.json) : vector.input;
    const text = stableStringify(value);
    expect(text).toBe(vector.canonical);
    if (vector.sha256) {
      expect(createHash('sha256').update(text, 'utf8').digest('hex')).toBe(vector.sha256);
    }
  });

  it.each(shared.invalid)('refuses $name', (vector) => {
    expect(() => stableStringify(JSON.parse(vector.json))).toThrow(TypeError);
  });
});
