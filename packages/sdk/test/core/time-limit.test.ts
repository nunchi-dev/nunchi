import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCollectors } from '../../src/core/runner.js';
import { timeLimit } from '../../src/core/time-limit.js';
import { fakeEnvironment } from '../fake-env.js';

describe('timeLimit', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const noClock = () => {
    throw new Error('no clock');
  };

  it('expires on time, and never once it was stopped', async () => {
    vi.useFakeTimers();
    const expire = vi.fn();
    timeLimit(100, expire);
    const stop = timeLimit(100, expire);
    stop();
    await vi.advanceTimersByTimeAsync(99);
    expect(expire).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(expire).toHaveBeenCalledTimes(1);
  });

  it('gives 50 ms more after a timer that fired late', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 0;
    vi.stubGlobal('performance', { now: () => now });
    const expire = vi.fn();
    const stopped = vi.fn();
    timeLimit(100, expire);
    const stop = timeLimit(100, stopped);
    now = 1000;
    await vi.advanceTimersByTimeAsync(100);
    stop();
    await vi.advanceTimersByTimeAsync(49);
    expect(expire).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(stopped).not.toHaveBeenCalled();
  });

  // Review finding sdk-worker-partial-r2-2: without performance.now, every collector failed.
  it.each([
    ['performance.now is missing', { performance: {} }],
    ['performance is missing', { performance: undefined }],
    ['no clock can be read', { performance: { now: noClock }, Date: { now: noClock } }],
    ['the clocks are not numbers', { performance: { now: () => 'x' }, Date: { now: () => null } }],
  ])('expires on time when %s', async (_name, globals) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const [name, value] of Object.entries(globals)) vi.stubGlobal(name, value);
    const expire = vi.fn();
    timeLimit(0, expire);
    await vi.advanceTimersByTimeAsync(0);
    expect(expire).toHaveBeenCalledTimes(1);
  });

  it('lets collectors run without performance.now', async () => {
    vi.stubGlobal('performance', {});
    const { results } = await runCollectors(
      [
        {
          id: 'env.navigator',
          version: 1,
          tier: 'T1',
          stability: 'S',
          cost: 'cheap',
          contexts: ['window'],
          timeoutMs: 1000,
          collect: async () => 'x',
        },
      ],
      { env: fakeEnvironment({}), context: 'window', consentTier: 'T1' },
    );
    expect(results).toMatchObject([{ ok: true, raw: 'x' }]);
  });
});
