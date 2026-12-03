import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EVENT_LOOP_TIMEOUT_MS } from '../../../src/collectors/_shared/util.js';
import { canvas2dCollector } from '../../../src/collectors/render/canvas.js';
import { fontsCollector } from '../../../src/collectors/render/fonts.js';
import { renderCollectors } from '../../../src/collectors/render/index.js';
import { webglParamsCollector } from '../../../src/collectors/render/webgl.js';
import { webglImageCollector } from '../../../src/collectors/render/webglImage.js';
import { testContext } from '../_shared/context.js';
import { fakeDocument } from './fake-canvas.js';

/**
 * `yieldToPage()` posts a background task through `scheduler.postTask` where it exists; this one
 * runs each task only when the test opens its gate, so each opened gate is one new task.
 */
const gates: Array<() => void> = [];
const scope = globalThis as { scheduler?: unknown };
beforeEach(() => {
  scope.scheduler = {
    postTask: (callback: () => unknown) =>
      new Promise((resolve) => {
        gates.push(() => resolve(callback()));
      }),
  };
});
afterEach(() => {
  delete scope.scheduler;
  gates.length = 0;
});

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
    // No WebGL in this window: recorded per variant (see webgl-fonts.test.ts), not a rejection.
    const raw = await finish(pending);
    expect(raw.variants.every((variant) => variant.error !== null)).toBe(true);
    await webglImageCollector.cleanup?.();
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

  it('starts no WebGL context once the run was aborted while it waited (review sdk-render-r2-1)', async () => {
    // A background task can wait past the run's timeout on a busy page; the runner then reports
    // a timeout and cleans up, so a context created afterwards would only block the page.
    const params = glWindow(['webgl', 'webgl2']);
    const paramsRun = new AbortController();
    const pendingParams = webglParamsCollector.collect(
      testContext(params.global, { signal: paramsRun.signal }),
    );
    const image = glWindow(['webgl']);
    const imageRun = new AbortController();
    const pendingImage = webglImageCollector.collect(
      testContext(image.global, { signal: imageRun.signal }),
    );
    await settle();
    paramsRun.abort();
    imageRun.abort();
    await finish(pendingParams.catch(() => undefined));
    await finish(pendingImage.catch(() => undefined));
    await expect(pendingParams).rejects.toMatchObject({ name: 'AbortError' });
    await expect(pendingImage).rejects.toMatchObject({ name: 'AbortError' });
    expect(params.requested).toEqual([]);
    expect(image.requested).toEqual([]);
  });

  it('stops render.webgl-params between contexts once the run was aborted', async () => {
    const { global, requested } = glWindow(['webgl', 'webgl2']);
    const run = new AbortController();
    const pending = webglParamsCollector.collect(testContext(global, { signal: run.signal }));
    await settle();
    await nextTask();
    expect(requested).toEqual(['webgl']);
    run.abort();
    await finish(pending.catch(() => undefined));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(requested).toEqual(['webgl']);
  });

  it('render.canvas2d draws nothing after an abort, and no further image after one mid-run', async () => {
    const before = fakeDocument();
    const early = new AbortController();
    const pendingEarly = canvas2dCollector.collect(
      testContext({ document: before.document }, { signal: early.signal }),
    );
    await settle();
    early.abort();
    await expect(finish(pendingEarly)).rejects.toMatchObject({ name: 'AbortError' });
    expect(before.canvases).toEqual([]);

    // Aborted while drawing the third canvas (a ThumbmarkJS run): that image completes, no
    // later one starts.
    const during = fakeDocument();
    const late = new AbortController();
    const createElement = during.document.createElement.bind(during.document);
    during.document.createElement = (tag: string) => {
      const element = createElement(tag);
      if (during.canvases.length === 3) late.abort();
      return element;
    };
    const pendingLate = canvas2dCollector.collect(
      testContext({ document: during.document }, { signal: late.signal }),
    );
    await expect(finish(pendingLate)).rejects.toMatchObject({ name: 'AbortError' });
    expect(during.canvases).toHaveLength(3);
  });

  it('render.fonts measures nothing once the run was aborted while it waited', async () => {
    // Without a document the measuring area would fail with its own error; the abort comes first.
    const run = new AbortController();
    const pending = fontsCollector.collect(testContext({}, { signal: run.signal }));
    await settle();
    run.abort();
    await expect(finish(pending)).rejects.toMatchObject({ name: 'AbortError' });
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
