import { describe, expect, it } from 'vitest';
import { attempt, encodeJs, jsNumber, opt, settle } from '../../src/core/probe.js';

describe('encodeJs (jsvalue)', () => {
  it('tags the numbers JSON cannot carry and keeps the rest', () => {
    expect([Number.NaN, Infinity, -Infinity, -0, 0, 1.5].map((n) => encodeJs(n))).toEqual([
      { $js: 'number', v: 'NaN' },
      { $js: 'number', v: 'Infinity' },
      { $js: 'number', v: '-Infinity' },
      { $js: 'number', v: '-0' },
      0,
      1.5,
    ]);
    expect(JSON.stringify(encodeJs(-0))).toBe('{"$js":"number","v":"-0"}');
  });

  it('tags undefined, typed arrays and host objects', () => {
    class WebGLShaderPrecisionFormat {}
    expect(encodeJs(undefined)).toEqual({ $js: 'undefined' });
    expect(encodeJs(new Float32Array([1, Number.NaN, -0]))).toEqual({
      $js: 'Float32Array',
      v: [1, 'NaN', '-0'],
    });
    expect(encodeJs(new Int32Array([1, 2]))).toEqual({ $js: 'Int32Array', v: [1, 2] });
    expect(encodeJs(new WebGLShaderPrecisionFormat())).toEqual({
      $js: 'object',
      v: 'WebGLShaderPrecisionFormat',
    });
    expect(encodeJs(() => 1)).toEqual({ $js: 'object', v: 'function' });
  });

  it('recurses into arrays and plain objects, keeping only present members', () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare.a = Infinity;
    expect(
      encodeJs({
        brands: [{ brand: 'Chromium', version: '143' }],
        wow64: false,
        missing: undefined,
      }),
    ).toEqual({
      brands: [{ brand: 'Chromium', version: '143' }],
      wow64: false,
      missing: { $js: 'undefined' },
    });
    expect(encodeJs(bare)).toEqual({ a: { $js: 'number', v: 'Infinity' } });
    expect(encodeJs([null, 'x', [true]])).toEqual([null, 'x', [true]]);
  });

  it('encodes numbers only through jsNumber and maps undefined to null through opt', () => {
    expect(jsNumber(Infinity)).toEqual({ $js: 'number', v: 'Infinity' });
    expect(jsNumber('3')).toBeNull();
    expect(opt(undefined)).toBeNull();
    expect(opt(0)).toBe(0);
    expect(opt('')).toBe('');
  });
});

describe('attempt and settle', () => {
  it('turn throws, rejections and timeouts into data', async () => {
    expect(attempt(() => 1)).toEqual({ ok: true, value: 1 });
    expect(
      attempt(() => {
        throw new RangeError('bad');
      }),
    ).toEqual({ ok: false, error: { name: 'RangeError', message: 'bad' } });
    expect(await settle(Promise.resolve(2), 50)).toEqual({ ok: true, value: 2 });
    const timedOut = await settle(new Promise(() => {}), 10, 'probe');
    expect(timedOut).toEqual({
      ok: false,
      error: { name: 'TimeoutError', message: 'probe exceeded 10 ms' },
    });
  });
});
