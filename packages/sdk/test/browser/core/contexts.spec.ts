import type { Collector } from '../../../src/index.js';
import { expect, test } from '../harness.js';

// Phase-t2 contexts must not outlive the run that started them (plan §7.5).

test.describe('execution contexts', () => {
  test('the shared worker ends once it answered, so the next run starts a fresh one', async ({
    harness,
    page,
  }) => {
    await harness.open();
    // A worker script URL of this test's own: the mock server counts its fetches, and only a
    // fresh shared-worker instance fetches its script again.
    const workerUrl = `/sdk/workers/worker.js?probe=${encodeURIComponent(harness.sid)}`;
    const runSharedWorker = () =>
      page.evaluate(async (url) => {
        const hostModule = '/sdk/workers/host.js';
        const { createContextRunners } = (await import(
          hostModule
        )) as typeof import('../../../src/workers/host.js');
        // The shared worker runs the context snapshot only; a stand-in descriptor selects it.
        const snapshot: Collector = {
          id: 'engine.context-consistency',
          version: 1,
          tier: 'T1',
          stability: 'S',
          cost: 'cheap',
          contexts: ['worker'],
          timeoutMs: 1000,
          collect: async () => ({}),
        };
        const runners = createContextRunners(window, {
          consentTier: 'T1',
          grantedPermissions: [],
          collectors: [snapshot],
          dedicatedWorker: false,
          serviceWorker: false,
          iframe: false,
          workerUrl: url,
          timeoutMs: 10_000,
        });
        const reports = await Promise.all(runners.map((run) => run()));
        return { runners: runners.length, results: reports.flatMap((report) => report.results) };
      }, workerUrl);

    const first = await runSharedWorker();
    expect(first.runners).toBe(1);
    expect(first.results.filter((result) => !result.ok)).toEqual([]);
    // The worker closes itself a task after answering; give the engine time to let it go.
    await page.waitForTimeout(500);
    const second = await runSharedWorker();
    expect(second.results.filter((result) => !result.ok)).toEqual([]);

    const { fetches } = await harness.captured();
    expect(fetches.map((fetch) => fetch.path)).toEqual([
      '/sdk/workers/worker.js',
      '/sdk/workers/worker.js',
    ]);
    await harness.expectClean();
  });
});
