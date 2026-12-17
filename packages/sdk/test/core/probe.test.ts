import { describe, expect, it } from 'vitest';
import { attempt, encodeJs, jsNumber, opt, settle, waitBudget } from '../../src/core/probe.js';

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

  // Review finding sdk-env-css-r5-4: one cyclic or throwing object a page put behind a property
  // threw out of the collector, and the whole record was lost.
  it('tags what it cannot write out and keeps the values around it', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(encodeJs(cyclic)).toEqual({ a: 1, self: { $js: 'object', v: 'Object' } });
    const list: unknown[] = ['x'];
    list.push(list);
    expect(encodeJs(list)).toEqual(['x', { $js: 'object', v: 'Array' }]);
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new TypeError('tampered');
        },
      },
    );
    expect(encodeJs({ hostile, b: 2 })).toEqual({ hostile: { $js: 'object', v: 'Object' }, b: 2 });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(encodeJs([proxy, 3])).toEqual([{ $js: 'object', v: 'object' }, 3]);
    expect(encodeJs({ $js: 'object' })).toEqual({ $js: 'object', v: 'Object' });
  });

  it('keeps an object that appears twice without containing itself', () => {
    const brand = { brand: 'Chromium' };
    expect(encodeJs([brand, brand])).toEqual([brand, brand]);
  });

  it('ends for values nested or grown past any real one', () => {
    const levels = (value: unknown): number =>
      Array.isArray(value)
        ? 1 + levels(value[0])
        : value !== null && typeof value === 'object'
          ? 1
          : 0;
    let deep: unknown = 0;
    for (let i = 0; i < 60; i++) deep = [deep];
    // The payload adds four levels around a raw value, and ingest refuses more than 56.
    expect(levels(encodeJs(deep))).toBeLessThan(40);
    let wide: unknown = 0;
    for (let i = 0; i < 30; i++) wide = [wide, wide];
    expect(JSON.stringify(encodeJs(wide)).length).toBeLessThan(1_000_000);
    expect(encodeJs(new Array(4_000_000_000))).toEqual({ $js: 'object', v: 'Array' });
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

describe('waitBudget', () => {
  it('leaves the margin before the deadline and never goes below zero', () => {
    expect(waitBudget(1000, () => 400, 800)).toBe(500);
    expect(waitBudget(1000, () => 950, 800)).toBe(0);
  });

  it('waits at most the cap, also with no deadline', () => {
    expect(waitBudget(10_000, () => 0, 800)).toBe(800);
    expect(waitBudget(Number.POSITIVE_INFINITY, () => 0, 800)).toBe(800);
  });

  it('waits the cap when the time left cannot be read (#59 review)', () => {
    expect(waitBudget(Number.NaN, () => Number.NaN, 800)).toBe(800);
    expect(waitBudget(1000, () => Number.NaN, 800)).toBe(800);
  });
});
