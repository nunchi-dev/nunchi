import { describe, expect, it, vi } from 'vitest';
import type { Collector, RunReport, SignalId, SignalResult } from '../../src/core/types.js';
import { runInSandboxedIframe } from '../../src/iframe/host.js';
import { createContextRunners } from '../../src/workers/host.js';
import type { RunRequest } from '../../src/workers/protocol.js';

// The probe service worker is persistent state in the visitor's profile, so it must be removed
// exactly once whenever register() resolves relative to the context deadline (plan §7.5).

const swCollector: Collector = {
  id: 'env.navigator',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['serviceworker'],
  timeoutMs: 100,
  collect: async () => ({}),
};

const EMPTY_REPORT: RunReport = { results: [], skipped: [], blobs: [] };

/**
 * navigator.serviceWorker whose register() resolves only when the test calls `register()`. The
 * probe answers every request with an empty report over the transferred port.
 */
function fakeServiceWorkers(options: { activated?: boolean } = {}) {
  const posted: RunRequest[] = [];
  let unregisterCalls = 0;
  const worker = Object.assign(new EventTarget(), {
    state: options.activated === false ? 'installing' : 'activated',
    postMessage(request: RunRequest, transfer: MessagePort[]) {
      posted.push(request);
      transfer[0]?.postMessage({ type: 'nunchi:report', id: request.id, report: EMPTY_REPORT });
    },
  });
  const registration = {
    active: options.activated === false ? null : worker,
    installing: options.activated === false ? worker : null,
    waiting: null,
    async unregister() {
      unregisterCalls += 1;
      return true;
    },
  };
  let resolveRegister: () => void = () => undefined;
  const registered = new Promise<typeof registration>((resolve) => {
    resolveRegister = () => resolve(registration);
  });
  return {
    container: { register: () => registered },
    posted,
    unregisterCalls: () => unregisterCalls,
    register: () => resolveRegister(),
    activate() {
      worker.state = 'activated';
      registration.active = worker;
      registration.installing = null;
      worker.dispatchEvent(new Event('statechange'));
    },
  };
}

/** Registration and activation count as the load: unless given, both limits are `timeoutMs`. */
function serviceWorkerRunner(
  container: object,
  timeoutMs: number,
  stop?: AbortSignal,
  loadTimeoutMs = timeoutMs,
) {
  const [runner] = createContextRunners(
    { navigator: { serviceWorker: container } },
    {
      consentTier: 'T1',
      grantedPermissions: [],
      collectors: [swCollector],
      dedicatedWorker: false,
      sharedWorker: false,
      iframe: false,
      serviceWorker: true,
      serviceWorkerUrl: 'https://lab.example/sdk/workers/sw.js',
      timeoutMs,
      loadTimeoutMs,
      ...(stop ? { stop } : {}),
    },
  );
  if (!runner) throw new Error('expected a service worker runner');
  return runner;
}

/** Lets a run that wrongly went on after the deadline reach its postMessage. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** A dedicated worker that sends what the test tells it to. */
function fakeWorkers() {
  const workers: FakeWorker[] = [];
  class FakeWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    terminated = false;
    request: RunRequest | null = null;
    constructor() {
      workers.push(this);
    }
    postMessage(request: RunRequest) {
      this.request = request;
    }
    terminate() {
      this.terminated = true;
    }
    /** A message from the worker, about the request of the page. */
    send(message: object) {
      this.onmessage?.({ data: { id: this.request?.id, ...message } } as MessageEvent);
    }
  }
  return { Worker: FakeWorker, workers };
}

describe('dedicated worker', () => {
  const IDS = ['env.navigator', 'env.intl', 'env.storage', 'env.hardware'] as const;
  const result = (id: SignalId, blobRefs?: string[]): SignalResult => ({
    id,
    v: 1,
    ctx: 'worker',
    ok: true,
    err: null,
    ms: 1,
    raw: { id },
    runs: 1,
    ...(blobRefs ? { blobRefs } : {}),
  });
  const blob = (sha256: string) => ({ sha256, mediaType: 'x/y', data: new Uint8Array(1) });

  function run(timeoutMs: number, stop?: AbortSignal, loadTimeoutMs = timeoutMs) {
    const { Worker, workers } = fakeWorkers();
    const [runner] = createContextRunners(
      { Worker },
      {
        consentTier: 'T1',
        grantedPermissions: [],
        collectors: IDS.map((id) => ({ ...swCollector, id, contexts: ['worker'] })),
        sharedWorker: false,
        serviceWorker: false,
        iframe: false,
        workerUrl: 'https://lab.example/sdk/workers/worker.js',
        timeoutMs,
        loadTimeoutMs,
        ...(stop ? { stop } : {}),
      },
    );
    if (!runner) throw new Error('expected a worker runner');
    const report = runner();
    return { report, worker: workers[0] as InstanceType<typeof Worker> };
  }

  // nunchi-dev/nunchi#59: one slow collector lost the results of all the others.
  it('keeps the results that arrived in time, in their order, and times the others out', async () => {
    const { report, worker } = run(60);
    worker.send({
      type: 'nunchi:skipped',
      skipped: [{ id: 'env.storage', reason: 'unsupported' }],
    });
    worker.send({ type: 'nunchi:result', result: result('env.hardware'), blobs: [] });
    worker.send({
      type: 'nunchi:result',
      result: result('env.navigator', ['b1']),
      blobs: [blob('b1')],
    });
    worker.send({ type: 'nunchi:result', id: 'other', result: result('env.intl'), blobs: [] });
    const { results, skipped, blobs } = await report;
    expect(results.map(({ id, ctx, ok }) => [id, ctx, ok])).toEqual([
      ['env.navigator', 'worker', true],
      ['env.intl', 'worker', false],
      ['env.hardware', 'worker', true],
    ]);
    expect(results[1]?.err).toEqual({
      name: 'TimeoutError',
      message: 'dedicated worker exceeded 60 ms',
    });
    expect(skipped).toEqual([{ id: 'env.storage', reason: 'unsupported' }]);
    expect(blobs.map(({ sha256 }) => sha256)).toEqual(['b1']);
    expect(worker.terminated).toBe(true);
  });

  // Container check: over a slow connection the worker's script took most of the 3 s limit to
  // download, and the worker then lost its results to that limit.
  it('counts the collection limit from when the worker has loaded', async () => {
    const { report, worker } = run(60, undefined, 5000);
    // The script downloads for longer than the collection limit.
    await new Promise((resolve) => setTimeout(resolve, 120));
    worker.send({ type: 'nunchi:skipped', skipped: [] });
    for (const id of IDS) worker.send({ type: 'nunchi:result', result: result(id), blobs: [] });
    worker.send({ type: 'nunchi:report', report: EMPTY_REPORT });
    const { results } = await report;
    expect(results.map(({ id, ok }) => [id, ok])).toEqual(IDS.map((id) => [id, true]));
  });

  it('still bounds a collection that starts late by the collection limit', async () => {
    const { report, worker } = run(60, undefined, 5000);
    await new Promise((resolve) => setTimeout(resolve, 120));
    worker.send({ type: 'nunchi:skipped', skipped: [] });
    worker.send({ type: 'nunchi:result', result: result('env.intl'), blobs: [] });
    const { results } = await report;
    expect(results.filter(({ ok }) => ok).map(({ id }) => id)).toEqual(['env.intl']);
    expect(results[0]?.err).toEqual({
      name: 'TimeoutError',
      message: 'dedicated worker exceeded 60 ms',
    });
  });

  it('gives up on a worker that does not load in its load limit', async () => {
    const { report, worker } = run(5000, undefined, 80);
    const { results } = await report;
    expect(results.every(({ ok }) => !ok)).toBe(true);
    expect(results[0]?.err).toEqual({
      name: 'TimeoutError',
      message: 'dedicated worker did not load in 80 ms',
    });
    expect(worker.terminated).toBe(true);
  });

  it('keeps them too when the worker fails', async () => {
    const { report, worker } = run(5000);
    worker.send({ type: 'nunchi:result', result: result('env.intl'), blobs: [] });
    worker.onerror?.({ message: 'out of memory', preventDefault() {} } as unknown as ErrorEvent);
    const { results } = await report;
    expect(results.map(({ id, ok }) => [id, ok])).toEqual([
      ['env.navigator', false],
      ['env.intl', true],
      ['env.storage', false],
      ['env.hardware', false],
    ]);
    expect(results[0]?.err).toEqual({ name: 'WorkerError', message: 'out of memory' });
  });

  it('gives the results in their order, whatever the order they arrived in', async () => {
    const { report, worker } = run(5000);
    for (const id of [...IDS].reverse()) {
      worker.send({ type: 'nunchi:result', result: result(id), blobs: [] });
    }
    worker.send({ type: 'nunchi:report', report: EMPTY_REPORT });
    expect((await report).results.map(({ id }) => id)).toEqual([...IDS]);
  });

  it('is terminated as soon as the run is stopped', async () => {
    const stop = new AbortController();
    const { report, worker } = run(5000, stop.signal);
    worker.send({ type: 'nunchi:result', result: result('env.intl'), blobs: [] });
    expect(worker.terminated).toBe(false);
    stop.abort();
    expect((await report).results.filter(({ ok }) => ok).map(({ id }) => id)).toEqual(['env.intl']);
    expect(worker.terminated).toBe(true);
  });

  it('keeps what is waiting in the queue when the page was blocked past the limit', async () => {
    const { report, worker } = run(60);
    const end = performance.now() + 150;
    while (performance.now() < end);
    setTimeout(() => {
      worker.send({ type: 'nunchi:result', result: result('env.intl'), blobs: [] });
    }, 5);
    expect((await report).results.filter(({ ok }) => ok).map(({ id }) => id)).toEqual(['env.intl']);
  });
});

describe('sandboxed iframe', () => {
  // Review finding sdk-worker-partial-r2-2.
  it('leaves nothing behind when it cannot be started', async () => {
    const listeners = new Set<unknown>();
    let removed = 0;
    const iframe = { setAttribute() {}, style: {}, remove: () => (removed += 1) };
    const scope = {
      document: {
        createElement: () => iframe,
        body: {
          appendChild() {
            throw new Error('not allowed');
          },
        },
      },
      addEventListener: (_: string, listener: unknown) => listeners.add(listener),
      removeEventListener: (_: string, listener: unknown) => listeners.delete(listener),
    };
    const request = {
      type: 'nunchi:run',
      id: 'r',
      consentTier: 'T1',
      grantedPermissions: [],
      ids: [],
    };
    await expect(
      runInSandboxedIframe(scope, 'https://lab.example/probe.js', request as RunRequest, {
        loadMs: 5000,
        ms: 5000,
        stop: undefined,
      }),
    ).rejects.toThrow('not allowed');
    expect(listeners.size).toBe(0);
    expect(removed).toBe(1);
  });

  it('ends soon after load when the probe never says it is ready', async () => {
    const listeners = new Set<unknown>();
    const children = new Set<object>();
    const iframe = Object.assign(new EventTarget(), {
      setAttribute() {},
      style: {},
      contentWindow: null,
      remove: () => children.delete(iframe),
    });
    const scope = {
      document: {
        createElement: () => iframe,
        body: { appendChild: (child: object) => children.add(child) },
      },
      addEventListener: (_: string, listener: unknown) => listeners.add(listener),
      removeEventListener: (_: string, listener: unknown) => listeners.delete(listener),
    };
    const request = { type: 'nunchi:run', id: 'r' } as RunRequest;
    const started = Date.now();
    const report = runInSandboxedIframe(scope, 'https://lab.example/probe.js', request, {
      loadMs: 10_000,
      ms: 3000,
      stop: undefined,
    });
    // The page's CSP blocked the probe: the frame loads, and nothing says it is ready.
    iframe.dispatchEvent(new Event('load'));
    await expect(report).rejects.toMatchObject({
      name: 'NetworkError',
      message: 'iframe probe did not say it was ready within 3000 ms of load',
    });
    // Three seconds after load, well before the 10 s load limit.
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
    expect(Date.now() - started).toBeLessThan(5000);
    expect([children.size, listeners.size]).toEqual([0, 0]);
  });

  it('is removed as soon as the run is stopped', async () => {
    const listeners = new Set<unknown>();
    const children = new Set<object>();
    const iframe: object = {
      setAttribute() {},
      style: {},
      remove: () => children.delete(iframe),
    };
    const scope = {
      document: {
        createElement: () => iframe,
        body: { appendChild: (child: object) => children.add(child) },
      },
      addEventListener: (_: string, listener: unknown) => listeners.add(listener),
      removeEventListener: (_: string, listener: unknown) => listeners.delete(listener),
    };
    const stop = new AbortController();
    const request = { type: 'nunchi:run', id: 'r' } as RunRequest;
    const url = 'https://lab.example/probe.js';
    const limit = { loadMs: 5000, ms: 5000, stop: stop.signal };
    const report = runInSandboxedIframe(scope, url, request, limit);
    expect([children.size, listeners.size]).toEqual([1, 1]);
    stop.abort();
    await expect(report).rejects.toMatchObject({ name: 'AbortError' });
    expect([children.size, listeners.size]).toEqual([0, 0]);
  });
});

describe('probe service worker', () => {
  it('unregisters a registration that resolves after the deadline and posts nothing', async () => {
    const sw = fakeServiceWorkers();
    const report = await serviceWorkerRunner(sw.container, 20)();
    expect(report.results).toMatchObject([
      { id: 'env.navigator', ctx: 'serviceworker', ok: false, err: { name: 'TimeoutError' } },
    ]);

    sw.register();
    await vi.waitFor(() => expect(sw.unregisterCalls()).toBe(1));
    await settle();
    expect(sw.posted).toEqual([]);
    expect(sw.unregisterCalls()).toBe(1);
  });

  it('posts nothing when activation outlasts the deadline', async () => {
    const sw = fakeServiceWorkers({ activated: false });
    sw.register();
    const report = await serviceWorkerRunner(sw.container, 20)();
    expect(report.results).toMatchObject([{ ok: false, err: { name: 'TimeoutError' } }]);

    sw.activate();
    await settle();
    expect(sw.posted).toEqual([]);
    expect(sw.unregisterCalls()).toBe(1);
  });

  it('posts nothing and is unregistered when the run is stopped', async () => {
    const sw = fakeServiceWorkers();
    const stop = new AbortController();
    const report = serviceWorkerRunner(sw.container, 5000, stop.signal)();
    stop.abort();
    expect((await report).results).toMatchObject([{ ok: false, err: { name: 'AbortError' } }]);
    sw.register();
    await vi.waitFor(() => expect(sw.unregisterCalls()).toBe(1));
    await settle();
    expect(sw.posted).toEqual([]);
  });

  it('counts registration and activation as the load, not as collection time', async () => {
    const sw = fakeServiceWorkers({ activated: false });
    sw.register();
    const report = serviceWorkerRunner(sw.container, 60, undefined, 5000)();
    // Activation takes longer than the collection limit; the probe then answers at once.
    setTimeout(() => sw.activate(), 120);
    expect(await report).toEqual(EMPTY_REPORT);
    expect(sw.posted).toHaveLength(1);
  });

  it('unregisters once after the probe answered in time', async () => {
    const sw = fakeServiceWorkers();
    sw.register();
    const report = await serviceWorkerRunner(sw.container, 5000)();
    expect(report).toEqual(EMPTY_REPORT);
    expect(sw.posted).toHaveLength(1);

    await vi.waitFor(() => expect(sw.unregisterCalls()).toBe(1));
    await settle();
    expect(sw.unregisterCalls()).toBe(1);
  });
});
