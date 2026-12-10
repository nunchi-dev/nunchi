import { readFileSync } from 'node:fs';
import type { Collector } from '../../../src/index.js';
import { expect, test } from '../harness.js';

/** The values of `ctx` that a payload may hold. */
const SCHEMA_CONTEXTS: readonly string[] = JSON.parse(
  readFileSync(
    new URL('../../../../../schemas/collect-payload.schema.json', import.meta.url),
    'utf8',
  ),
).$defs.execContext.enum;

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
          contexts: ['sharedworker'],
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

  // A shared worker's records said `worker`, like those of the dedicated worker.
  test('each context names itself as the payload schema does', async ({ harness, page }) => {
    await harness.open();
    const results = await page.evaluate(async () => {
      const hostModule = '/sdk/workers/host.js';
      const { createContextRunners } = (await import(
        hostModule
      )) as typeof import('../../../src/workers/host.js');
      const runners = createContextRunners(window, {
        consentTier: 'T1',
        grantedPermissions: [],
        only: ['engine.context-consistency'],
        timeoutMs: 10_000,
      });
      const reports = await Promise.all(runners.map((run) => run()));
      return reports
        .flatMap((report) => report.results)
        .map(({ ctx, ok, raw }) => [ctx, ok ? (raw as { globalScope: string }).globalScope : null]);
    });
    // The iframe's global is a Window too. A context that an engine cannot run still has a record.
    const scopes = new Map([
      ['worker', '[object DedicatedWorkerGlobalScope]'],
      ['sharedworker', '[object SharedWorkerGlobalScope]'],
      ['serviceworker', '[object ServiceWorkerGlobalScope]'],
      ['iframe', '[object Window]'],
    ]);
    expect(results.map(([ctx]) => ctx)).toEqual([...scopes.keys()]);
    expect(SCHEMA_CONTEXTS).toEqual(expect.arrayContaining([...scopes.keys()]));
    for (const [ctx, scope] of results) {
      if (scope !== null) expect(scope, String(ctx)).toBe(scopes.get(String(ctx)));
    }
    expect(results.filter(([, scope]) => scope !== null).map(([ctx]) => ctx)).toEqual(
      expect.arrayContaining(['worker', 'sharedworker']),
    );
    await harness.expectClean();
  });

  // nunchi-dev/nunchi#59: the worker sent one report at the end, so one collector that outlasted
  // the page's wait turned the results of all the others into timeouts.
  const BLOCK = 'const end = Date.now() + 8000; while (Date.now() < end);';
  const SLOW = [
    { name: 'waits', id: 'env.intl', collect: '() => new Promise(() => {})', first: false },
    // Review finding sdk-worker-partial-r2-1: one that blocks the worker held back even the
    // results that were ready when it started.
    {
      name: 'blocks the worker',
      id: 'env.intl',
      collect: `async () => { ${BLOCK} }`,
      first: false,
    },
    // Review finding sdk-worker-partial-r3-1: Firefox and WebKit ran the step that blocks before
    // they started the collectors after it.
    {
      name: 'comes first, yields and then blocks the worker',
      id: 'render.webgl-params',
      collect: `async () => { await yieldToPage(); ${BLOCK} }`,
      first: true,
    },
  ];
  for (const { name, ...slow } of SLOW) {
    test(`a slow collector that ${name} costs only its own result`, async ({ harness, page }) => {
      await harness.open();
      const results = await page.evaluate(async (slow) => {
        const hostModule = '/sdk/workers/host.js';
        const { createContextRunners } = (await import(
          hostModule
        )) as typeof import('../../../src/workers/host.js');
        const descriptor = (id: Collector['id']): Collector => ({
          id,
          version: 1,
          tier: 'T1',
          stability: 'S',
          cost: 'cheap',
          contexts: ['worker'],
          timeoutMs: 10_000,
          collect: async () => ({}),
        });
        // A worker with collectors of its own. The limit of the slow one is longer than the page
        // waits, as that of the render collectors is.
        const script = `
        import { yieldToPage } from '${location.origin}/sdk/collectors/_shared/util.js';
        import { answer } from '${location.origin}/sdk/workers/protocol.js';
        const collector = (id, collect) => ({
          id, version: 1, tier: 'T1', stability: 'S', cost: 'cheap', contexts: ['worker'],
          timeoutMs: 10000, collect,
        });
        const collectors = [
          collector('env.navigator', async () => 'first'),
          collector('env.storage', async () => 'second'),
        ];
        const slow = collector('${slow.id}', ${slow.collect});
        if (${slow.first}) collectors.unshift(slow);
        else collectors.push(slow);
        onmessage = (event) => {
          const post = (progress) => postMessage(progress);
          void answer(event.data, 'worker', post, collectors).then(post);
        };`;
        const workerUrl = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
        const runners = createContextRunners(window, {
          consentTier: 'T1',
          grantedPermissions: [],
          collectors: ['env.navigator', slow.id, 'env.storage'].map((id) =>
            descriptor(id as Collector['id']),
          ),
          sharedWorker: false,
          serviceWorker: false,
          iframe: false,
          workerUrl,
          timeoutMs: 3000,
        });
        const reports = await Promise.all(runners.map((run) => run()));
        return reports.flatMap((report) => report.results);
      }, slow);
      expect(results).toMatchObject([
        { id: 'env.navigator', ctx: 'worker', ok: true, raw: 'first' },
        {
          id: slow.id,
          ctx: 'worker',
          ok: false,
          err: { name: 'TimeoutError', message: 'dedicated worker exceeded 3000 ms' },
        },
        { id: 'env.storage', ctx: 'worker', ok: true, raw: 'second' },
      ]);
    });
  }

  // nunchi-dev/nunchi#59: after a block, the overdue timer of the limit ran before the event that
  // the collector was waiting for.
  test('a blocked main thread does not cost a collector the event it waits for', async ({
    harness,
    page,
  }) => {
    await harness.open();
    const results = await page.evaluate(async () => {
      const sdk = window.__nunchiSdk;
      if (!sdk) throw new Error('SDK not loaded');
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const collector = (
        id: Collector['id'],
        timeoutMs: number,
        collect: () => Promise<unknown>,
      ): Collector => ({
        id,
        version: 1,
        tier: 'T1',
        stability: 'S',
        cost: 'cheap',
        contexts: ['window'],
        timeoutMs,
        collect,
      });
      const report = await sdk.runCollectors(
        [
          collector('env.navigator', 600, async () => {
            await wait(400);
            const { port1, port2 } = new MessageChannel();
            await new Promise((resolve) => {
              port1.onmessage = resolve;
              port2.postMessage(null);
            });
            return 'message';
          }),
          collector('env.intl', 600, async () => {
            await wait(400);
            const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(100_000));
            return digest.byteLength;
          }),
          collector('env.screen', 10_000, async () => {
            await wait(1);
            const end = performance.now() + 1500;
            while (performance.now() < end);
            return 'blocked';
          }),
        ],
        { env: sdk.currentEnvironment(), context: 'window', consentTier: 'T1' },
      );
      return report.results.map(({ id, ok, raw, err }) => ({ id, ok, raw, err }));
    });
    expect(results).toEqual([
      { id: 'env.navigator', ok: true, raw: 'message', err: null },
      { id: 'env.intl', ok: true, raw: 32, err: null },
      { id: 'env.screen', ok: true, raw: 'blocked', err: null },
    ]);
  });
});
