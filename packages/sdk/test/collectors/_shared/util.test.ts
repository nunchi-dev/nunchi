import { describe, expect, it } from 'vitest';
import {
  finiteOrNull,
  isGecko,
  settleAll,
  sleep,
  within,
} from '../../../src/collectors/_shared/util.js';

describe('collector utilities', () => {
  it('keeps non-finite numbers out of raw values', () => {
    expect(finiteOrNull(1.5)).toBe(1.5);
    expect(finiteOrNull(-0)).toBe(-0);
    expect(finiteOrNull(Number.NaN)).toBeNull();
    expect(finiteOrNull(Number.POSITIVE_INFINITY)).toBeNull();
    expect(finiteOrNull('1')).toBeNull();
  });

  it('detects SpiderMonkey only by its InternalError global', () => {
    expect(isGecko({ InternalError: class {} })).toBe(true);
    expect(isGecko({})).toBe(false);
  });

  it('settles with the value, the fallback after a timeout, or the fallback on abort', async () => {
    expect(await within(Promise.resolve(1), 50, 'late')).toBe(1);
    expect(await within(new Promise(() => undefined), 5, 'late')).toBe('late');
    const controller = new AbortController();
    const pending = within(new Promise(() => undefined), 10_000, 'aborted', controller.signal);
    controller.abort();
    expect(await pending).toBe('aborted');
  });

  it('swallows a rejection that arrives after the timeout', async () => {
    let reject: (error: Error) => void = () => undefined;
    const late = new Promise<never>((_, r) => {
      reject = r;
    });
    expect(await within(late, 5, 'timeout')).toBe('timeout');
    reject(new Error('too late'));
    await sleep(5);
  });

  it('keeps every outcome in input order', async () => {
    const outcomes = await settleAll([1, 2, 3], async (n) => {
      if (n === 2) throw new TypeError('two');
      return n * 10;
    });
    expect(outcomes.map((o) => o.value)).toEqual([10, null, 30]);
    expect(outcomes[1]?.error).toEqual({ name: 'TypeError', message: 'two' });
  });
});
