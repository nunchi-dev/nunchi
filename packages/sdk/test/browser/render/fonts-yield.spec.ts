import { expect, test } from '../harness.js';

// render.fonts measures some 50 chunks of families. It used to yield before each one; in WebKit,
// which has no scheduler.postTask, every yield is a message task that arrives 15–30 ms later, so
// the collector stayed open for 1.8 s while its layouts took under 150 ms, and phase t1 went past
// the 1.5 s of the P1 criterion. With a clock that never advances no slice of work ever ends, so
// only the step that starts the probing yields.
test('render.fonts yields by elapsed work, not before every chunk', async ({ harness, page }) => {
  await harness.openCollect({ contexts: 'off', interaction: 'off', autorun: '0' });
  const outcome = await page.evaluate(async () => {
    const sdk = window.__nunchiSdk;
    if (!sdk) throw new Error('the SDK is not loaded');
    let yields = 0;
    const scheduler = (globalThis as { scheduler?: { postTask?: unknown } }).scheduler;
    if (scheduler && typeof scheduler.postTask === 'function') {
      const postTask = scheduler.postTask.bind(scheduler) as (...args: unknown[]) => unknown;
      scheduler.postTask = (...args: unknown[]) => {
        yields++;
        return postTask(...args);
      };
    } else {
      const Channel = MessageChannel;
      window.MessageChannel = class extends Channel {
        constructor() {
          super();
          yields++;
        }
      };
    }
    const fonts = sdk.collectors.find((collector) => collector.id === 'render.fonts');
    if (!fonts) throw new Error('render.fonts is not registered');
    const env = { ...sdk.currentEnvironment(), now: () => 0 };
    const report = await sdk.runSchedule([fonts], {
      env,
      context: 'window',
      consentTier: 'T1',
      grantedPermissions: [],
      phases: ['t1'],
    });
    const result = report.results[0];
    return { ok: result?.ok, err: result?.err, yields };
  });
  expect(outcome.ok, JSON.stringify(outcome.err)).toBe(true);
  // The step that starts the probing; the iframe probes wait for their own load events.
  expect(outcome.yields).toBe(1);
  await harness.expectClean();
});
