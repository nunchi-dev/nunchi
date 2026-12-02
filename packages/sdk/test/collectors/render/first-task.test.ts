import { afterEach, describe, expect, it, vi } from 'vitest';

/** Every `yieldToPage()` waits until the test opens it, so each opened gate is one new task. */
const gates: Array<() => void> = [];
vi.mock('../../../src/collectors/_shared/util.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/collectors/_shared/util.js')>();
  return {
    ...actual,
    yieldToPage: () =>
      new Promise<void>((resolve) => {
        gates.push(resolve);
      }),
  };
});

import { EVENT_LOOP_TIMEOUT_MS } from '../../../src/collectors/_shared/util.js';
import { canvas2dCollector } from '../../../src/collectors/render/canvas.js';
import { renderCollectors } from '../../../src/collectors/render/index.js';
import { webglParamsCollector } from '../../../src/collectors/render/webgl.js';
import { webglImageCollector } from '../../../src/collectors/render/webglImage.js';
import { testContext } from '../_shared/context.js';
import { fakeDocument } from './fake-canvas.js';

async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

/** Runs the task the collector waits for. */
async function nextTask(): Promise<void> {
  const open = gates.shift();
  expect(open, 'the collector waits for a task').toBeDefined();
  open?.();
  await settle();
}

/** Opens every task the collector asks for until it settles. */
async function finish<T>(pending: Promise<T>): Promise<T> {
  let done = false;
  pending.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  for (let i = 0; i < 1000 && !done; i++) {
    gates.shift()?.();
    await settle();
  }
  return pending;
}

/** A window whose canvases record every context request and return a bare context for `types`. */
function glWindow(types: readonly string[]) {
  const requested: string[] = [];
  const gl = {
    getParameter: () => null,
    getSupportedExtensions: () => [],
    getExtension: () => null,
    getShaderPrecisionFormat: () => null,
    getContextAttributes: () => null,
  };
  const global = {
    WebGLRenderingContext: () => undefined,
    document: {
      createElement: () => ({
        width: 300,
        height: 150,
        getContext: (type: string) => {
          requested.push(type);
          return types.includes(type) ? gl : null;
        },
      }),
    },
  };
  return { global, requested };
}

// W1's runner starts every collector in one task, so whatever a collector does before its first
// yield adds to that task. In a cold Firefox, the three WebGL contexts of render.webgl-params and
// the first ones of render.webgl-image and render.canvas2d made it a 1.3–2.6 s block in which
// no other collector's render, decode or timer could run.
describe('heavy render work stays out of the task that starts the run', () => {
  afterEach(() => {
    gates.length = 0;
  });

  it('render.webgl-params creates each WebGL context in a task of its own', async () => {
    const { global, requested } = glWindow(['webgl', 'webgl2']);
    const pending = webglParamsCollector.collect(testContext(global));
    await settle();
    expect(requested).toEqual([]);
    await nextTask();
    expect(requested).toEqual(['webgl']);
    await nextTask();
    expect(requested).toEqual(['webgl', 'webgl2']);
    await nextTask();
    expect(requested).toEqual(['webgl', 'webgl2', 'webgl']);
    await expect(pending).resolves.toMatchObject({ contextType: 'webgl', error: null });
  });

  it('render.webgl-image creates no context before its first task', async () => {
    const { global, requested } = glWindow([]);
    const pending = webglImageCollector.collect(testContext(global));
    await settle();
    expect(requested).toEqual([]);
    await nextTask();
    expect(requested).toEqual(['webgl']);
    await expect(finish(pending)).rejects.toThrow('WebGL is not available');
  });

  it('render.canvas2d draws nothing before its first task', async () => {
    const { document, canvases } = fakeDocument();
    const pending = canvas2dCollector.collect(testContext({ document }));
    await settle();
    expect(canvases).toEqual([]);
    const raw = await finish(pending);
    expect(canvases.length).toBeGreaterThan(0);
    expect(raw.variants.every((variant) => variant.error === null)).toBe(true);
  });

  it('lets the render collectors that wait on the event loop outlast the others', () => {
    // Each waits behind the other collectors' main-thread work for every task it yields to.
    const waiting = [
      'render.canvas2d',
      'render.fonts',
      'render.webgl-image',
      'render.webgl-params',
    ];
    for (const id of waiting) {
      const collector = renderCollectors.find((c) => c.id === id);
      expect(collector?.timeoutMs, id).toBeGreaterThanOrEqual(EVENT_LOOP_TIMEOUT_MS);
    }
  });
});
