import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  finiteOrNull,
  isGecko,
  settleAll,
  sleep,
  slicedYield,
  stopIfAborted,
  within,
  yieldOrAbort,
  yieldToPage,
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

describe('yieldToPage', () => {
  const scope = globalThis as { scheduler?: unknown };
  afterEach(() => {
    delete scope.scheduler;
  });

  it('waits for a background-priority task where scheduler.postTask exists', async () => {
    // Heavy render steps then run only when no render, decode or timer of another collector
    // waits: as ordinary tasks they took turns with those, which timed out in a cold Firefox.
    const postTask = vi.fn((callback: () => void, _options: { priority: string }) =>
      Promise.resolve(callback()),
    );
    scope.scheduler = { postTask };
    await yieldToPage();
    expect(postTask).toHaveBeenCalledTimes(1);
    expect(postTask.mock.calls[0]?.[1]).toEqual({ priority: 'background' });
  });

  it('falls back to a message task where postTask is missing or throws', async () => {
    scope.scheduler = {
      postTask: () => {
        throw new TypeError('unsupported priority');
      },
    };
    await expect(yieldToPage()).resolves.toBeUndefined();
    delete scope.scheduler;
    await expect(yieldToPage()).resolves.toBeUndefined();
  });

  it('stops a collector at the yield after its run was aborted (review sdk-render-r2-1)', async () => {
    const run = new AbortController();
    expect(() => stopIfAborted(run.signal)).not.toThrow();
    await expect(yieldOrAbort(run.signal)).resolves.toBeUndefined();
    const pending = yieldOrAbort(run.signal);
    run.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(() => stopIfAborted(run.signal)).toThrow(
      expect.objectContaining({ name: 'AbortError' }),
    );
  });
});

describe('slicedYield', () => {
  const scope = globalThis as { scheduler?: unknown };
  afterEach(() => {
    delete scope.scheduler;
  });

  // In WebKit every yield is a message task that arrives 15–30 ms later: render.fonts yielded
  // before each of its ~50 chunks and stayed open for 1.8 s, which kept phase t1 over 1.5 s.
  it('yields on the first call, then only once a slice of work ran since the last yield', async () => {
    const postTask = vi.fn((callback: () => void, _options: { priority: string }) =>
      Promise.resolve(callback()),
    );
    scope.scheduler = { postTask };
    let clock = 1000;
    const step = slicedYield(new AbortController().signal, () => clock, 32);
    await step();
    expect(postTask).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 50; i++) {
      clock += 0.5;
      await step();
    }
    expect(postTask).toHaveBeenCalledTimes(1);
    clock = 1032;
    await step();
    expect(postTask).toHaveBeenCalledTimes(2);
    clock = 1063.9;
    await step();
    expect(postTask).toHaveBeenCalledTimes(2);
    clock = 1064;
    await step();
    expect(postTask).toHaveBeenCalledTimes(3);
  });

  it('still stops at a step that does not yield once the run was aborted', async () => {
    const postTask = vi.fn((callback: () => void) => Promise.resolve(callback()));
    scope.scheduler = { postTask };
    const run = new AbortController();
    const step = slicedYield(run.signal, () => 0);
    await step();
    run.abort();
    await expect(step()).rejects.toMatchObject({ name: 'AbortError' });
    expect(postTask).toHaveBeenCalledTimes(1);
  });
});
