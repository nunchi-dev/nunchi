import { afterEach, describe, expect, it, vi } from 'vitest';
import { webgpuCollector } from '../../../src/collectors/render/webgpu.js';
import { testContext } from '../_shared/context.js';

/** A `navigator.gpu` whose default adapter request behaves as given. Windows: one request only. */
function gpuWindow(requestAdapter: () => Promise<unknown>) {
  return {
    navigator: {
      platform: 'Win32',
      gpu: {
        getPreferredCanvasFormat: () => 'bgra8unorm',
        requestAdapter,
      },
    },
  };
}

describe('render.webgpu (R8) adapter requests', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('records a request that never settles as a TimeoutError, not as "no adapter" (sdk-render-7)', async () => {
    vi.useFakeTimers();
    const pending = webgpuCollector.collect(
      testContext(gpuWindow(() => new Promise(() => undefined))),
    );
    await vi.advanceTimersByTimeAsync(800);
    const raw = await pending;
    expect(raw.adapters).toEqual([
      {
        request: 'default',
        info: null,
        isFallbackAdapter: null,
        features: null,
        limits: null,
        error: { name: 'TimeoutError', message: 'requestAdapter did not settle within 800 ms' },
      },
    ]);
  });

  it('waits for no adapter past the deadline and keeps the adapter it read (#59)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const started = Date.now();
    const requestDevice = vi.fn(async () => {
      throw new Error('no device in this test');
    });
    const adapter = { info: { vendor: 'v' }, features: new Set(), limits: {}, requestDevice };
    let calls = 0;
    const requestAdapter = vi.fn(() => {
      calls += 1;
      // The default adapter arrives; the low-power and high-performance requests hang.
      return calls === 1 ? Promise.resolve(adapter) : new Promise(() => undefined);
    });
    const ctx = testContext(
      {
        navigator: {
          platform: 'Linux x86_64',
          gpu: { getPreferredCanvasFormat: () => 'x', requestAdapter },
        },
      },
      { deadline: 1500 },
    );
    let raw: Awaited<ReturnType<typeof webgpuCollector.collect>> | undefined;
    void webgpuCollector
      .collect({ ...ctx, env: { ...ctx.env, now: () => Date.now() - started } })
      .then((value) => {
        raw = value;
      });
    // 800 ms for low-power, then the 600 ms left before the margin for high-performance.
    await vi.advanceTimersByTimeAsync(1400);
    expect(raw?.adapters.map(({ request, error }) => [request, error])).toEqual([
      ['default', null],
      [
        'low-power',
        { name: 'TimeoutError', message: 'requestAdapter did not settle within 800 ms' },
      ],
      [
        'high-performance',
        {
          name: 'TimeoutError',
          message: "requestAdapter did not settle before the collector's time limit",
        },
      ],
    ]);
    expect(raw?.adapters[0]?.info?.vendor).toBe('v');
    expect(raw?.computeError).toEqual({
      name: 'TimeoutError',
      message: 'no time was left for the compute probe',
    });
    expect(requestDevice).not.toHaveBeenCalled();
  });

  it('gives up on a compute step that does not end before the deadline (#59)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const adapter = {
      info: {},
      features: new Set(),
      limits: {},
      requestDevice: () => new Promise(() => undefined),
    };
    // tickMs 0: the clock stays at 0, so 900 ms are left after the margin.
    const ctx = testContext(
      gpuWindow(async () => adapter),
      { deadline: 1000, tickMs: 0 },
    );
    let raw: Awaited<ReturnType<typeof webgpuCollector.collect>> | undefined;
    void webgpuCollector.collect(ctx).then((value) => {
      raw = value;
    });
    await vi.advanceTimersByTimeAsync(900);
    expect(raw?.adapters).toHaveLength(1);
    expect(raw?.computeBits).toBeNull();
    expect(raw?.computeError).toEqual({
      name: 'TimeoutError',
      message: "the compute probe did not finish before the collector's time limit",
    });
  });

  it('asks for no device once the run is stopped', async () => {
    const requestDevice = vi.fn(async () => {
      throw new Error('no device in this test');
    });
    const adapter = { info: {}, features: new Set(), limits: {}, requestDevice };
    const controller = new AbortController();
    const requestAdapter = vi.fn(async () => {
      // As the page is told of the adapter, the visitor stops the run.
      queueMicrotask(() => queueMicrotask(() => controller.abort()));
      return adapter;
    });
    const { signal } = controller;
    const pending = webgpuCollector.collect(testContext(gpuWindow(requestAdapter), { signal }));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestDevice).not.toHaveBeenCalled();
  });

  it('keeps a genuine null adapter distinct: no adapter and no error', async () => {
    const raw = await webgpuCollector.collect(testContext(gpuWindow(async () => null)));
    expect(raw.adapters).toEqual([
      {
        request: 'default',
        info: null,
        isFallbackAdapter: null,
        features: null,
        limits: null,
        error: null,
      },
    ]);
    expect(raw.computeBits).toBeNull();
    expect(raw.computeError).toBeNull();
  });

  it('records an adapter that settles in time, with isFallbackAdapter from its info', async () => {
    const adapter = {
      info: { vendor: 'nvidia', architecture: 'ampere', isFallbackAdapter: false },
      features: new Set(['timestamp-query']),
      limits: { maxTextureDimension2D: 16384 },
      requestDevice: async () => {
        throw new Error('no device in this test');
      },
    };
    const raw = await webgpuCollector.collect(testContext(gpuWindow(async () => adapter)));
    expect(raw.adapters[0]).toMatchObject({
      request: 'default',
      info: { vendor: 'nvidia', architecture: 'ampere' },
      isFallbackAdapter: false,
      features: ['timestamp-query'],
      error: null,
    });
    expect(raw.adapters[0]?.limits?.maxTextureDimension2D).toBe(16384);
    expect(raw.computeError?.message).toBe('no device in this test');
  });
});
