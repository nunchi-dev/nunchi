import { describe, expect, it } from 'vitest';
import { BATCH_LIMITS, parseBatch, validateBatch } from '../../src/core/batch.ts';

const valid = () => ({
  v: 1,
  doc: { id: '0123456789abcdef', url: 'https://shop.example/', top: true },
  events: [
    {
      seq: 1,
      t: 12.5,
      kind: 'canvas.readback',
      api: 'HTMLCanvasElement.toDataURL',
      script: { url: 'https://cdn.example/fp.js', line: 1, col: 2 },
      stack: ['f (https://cdn.example/fp.js:1:2)'],
      data: { canvas: 1, width: 10 },
    },
  ],
  suppressed: { 'canvas.readback HTMLCanvasElement.toDataURL': 3 },
});

describe('validateBatch', () => {
  it('accepts a well-formed batch and copies only known fields', () => {
    const input = { ...valid(), extra: 'dropped' };
    const batch = validateBatch(input);
    expect(batch).toEqual(valid());
    expect(batch).not.toHaveProperty('extra');
  });

  it('rejects wrong versions, documents and shapes', () => {
    expect(validateBatch({ ...valid(), v: 2 })).toBeUndefined();
    expect(validateBatch({ ...valid(), doc: { id: 'x', url: 'u' } })).toBeUndefined();
    expect(validateBatch({ ...valid(), events: 'no' })).toBeUndefined();
    expect(validateBatch(null)).toBeUndefined();
  });

  it('accepts only document ids in the observer format', () => {
    const withId = (id: unknown) => validateBatch({ ...valid(), doc: { ...valid().doc, id } });
    expect(withId('fedcba9876543210')?.doc.id).toBe('fedcba9876543210');
    // Names an object already has, ids a consumer keeps for itself, and other shapes.
    for (const id of ['constructor', '__proto__', 'toString', 'webRequest', 'abc', '', 42]) {
      expect(withId(id)).toBeUndefined();
    }
    expect(withId('0123456789ABCDEF')).toBeUndefined();
    expect(withId('0123456789abcdef0')).toBeUndefined();
  });

  it('drops unknown kinds, oversized data and malformed events', () => {
    const batch = valid();
    batch.events.push(
      { ...batch.events[0], kind: 'made.up' } as never,
      { ...batch.events[0], data: { blob: 'x'.repeat(BATCH_LIMITS.maxEventDataChars) } } as never,
      { seq: 'x' } as never,
    );
    expect(validateBatch(batch)?.events).toHaveLength(1);
  });

  it('caps events per batch and stack frames per event', () => {
    const batch = valid();
    const first = batch.events[0];
    if (!first) throw new Error('fixture');
    first.stack = Array.from({ length: 20 }, () => 'f');
    batch.events = Array.from({ length: BATCH_LIMITS.maxEventsPerBatch + 10 }, () => first);
    const result = validateBatch(batch);
    expect(result?.events).toHaveLength(BATCH_LIMITS.maxEventsPerBatch);
    expect(result?.events[0]?.stack).toHaveLength(BATCH_LIMITS.maxStackFrames);
  });
});

describe('parseBatch', () => {
  it('parses JSON strings and rejects everything else', () => {
    expect(parseBatch(JSON.stringify(valid()))).toEqual(valid());
    expect(parseBatch('{not json')).toBeUndefined();
    expect(parseBatch({})).toBeUndefined();
    expect(parseBatch('x'.repeat(BATCH_LIMITS.maxBatchChars + 1))).toBeUndefined();
  });
});
