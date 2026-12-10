import { describe, expect, it, vi } from 'vitest';
import type { Collector, RunReport } from '../../src/core/types.js';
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

function serviceWorkerRunner(container: object, timeoutMs: number) {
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
    },
  );
  if (!runner) throw new Error('expected a service worker runner');
  return runner;
}

/** Lets a run that wrongly went on after the deadline reach its postMessage. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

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
