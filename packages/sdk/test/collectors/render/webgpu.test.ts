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
