import { describe, expect, it } from 'vitest';
import { encodeJs, jsNumber } from '../../../src/collectors/_shared/jsvalue.js';

describe('jsvalue encoding (W9 tagged form)', () => {
  it('keeps JSON values and tags what JSON would lose', () => {
    expect(encodeJs(1.5)).toBe(1.5);
    expect(encodeJs('x')).toBe('x');
    expect(encodeJs(null)).toBeNull();
    expect(encodeJs(Number.NaN)).toEqual({ $js: 'number', v: 'NaN' });
    expect(encodeJs(Number.NEGATIVE_INFINITY)).toEqual({ $js: 'number', v: '-Infinity' });
    expect(encodeJs(-0)).toEqual({ $js: 'number', v: '-0' });
    expect(encodeJs(undefined)).toEqual({ $js: 'undefined' });
  });

  it('tags typed arrays with their constructor and writes special values as strings', () => {
    expect(encodeJs(Float32Array.from([1, Number.POSITIVE_INFINITY]))).toEqual({
      $js: 'Float32Array',
      v: [1, 'Infinity'],
    });
    expect(encodeJs(Int32Array.from([32767, 32767]))).toEqual({
      $js: 'Int32Array',
      v: [32767, 32767],
    });
  });

  it('names host objects instead of serialising them, and recurses into plain data', () => {
    class WebGLBuffer {}
    expect(encodeJs(new WebGLBuffer())).toEqual({ $js: 'object', v: 'WebGLBuffer' });
    expect(encodeJs({ a: [Number.NaN, 2], b: undefined })).toEqual({
      a: [{ $js: 'number', v: 'NaN' }, 2],
      b: { $js: 'undefined' },
    });
  });

  it('encodes numbers only, anything else as null', () => {
    expect(jsNumber(Number.POSITIVE_INFINITY)).toEqual({ $js: 'number', v: 'Infinity' });
    expect(jsNumber('3')).toBeNull();
  });
});
