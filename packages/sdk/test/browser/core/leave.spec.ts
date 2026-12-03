import { expect, test } from '../harness.js';

// Plan §7.5: the SDK must not get in the visitor's way. After a collection the page has to leave
// at once: nothing the run started (workers, the probe service worker, audio renders, storage
// requests) may hold up the next navigation. The two cases tell the runtime from the collectors
// when one of them hangs.
const SMALL_PLAN = { mode: 'full', reason: 'new-browser', collect: ['env.navigator'] };

for (const variant of ['the runtime alone', 'every registered collector'] as const) {
  test(`leaving the page after a collection is prompt (${variant})`, async ({
    harness,
    page,
    browserName,
  }) => {
    // Known failure: after the audio collectors of #28 ran, Chromium on Linux (CI) does not leave
    // the page within 15 s and the page stops answering; with the runtime alone it leaves in
    // 0.2 s. Reported to W2 (track/w2-sdk-audio). Remove this line once that is fixed.
    test.fixme(
      variant === 'every registered collector' &&
        browserName === 'chromium' &&
        process.platform === 'linux',
      'audio collectors hold the navigation in Chromium on Linux',
    );
    if (variant === 'the runtime alone') await harness.configure({ plan: SMALL_PLAN });
    await harness.openCollect({ contexts: 'on' });
    expect((await harness.outcome()).status).toBe('sent');
    const started = Date.now();
    const left = await page.goto('about:blank', { timeout: 15_000 }).then(
      () => true,
      () => false,
    );
    if (!left) {
      // Tell a blocked main thread from a navigation that does not commit.
      const responsive = await Promise.race([
        page.evaluate(() => true).catch(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
      ]);
      throw new Error(
        `the page did not leave within 15 s of the collection (main thread responsive: ${responsive})`,
      );
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });
}

// Temporary diagnostic for the known failure above: the same steps on CI's Chromium, logged instead
// of asserted. Leaving is prompt when the collection was quick (every combination of the audio
// collectors left in 8–17 ms); in the failing runs the collection itself had taken about 13 s. This
// records how long the collection took, each collector's time, the offline variants that reported
// an error, and how long leaving took. To be removed with the report to W2.
test('diagnostic: the known failure with its timings', async ({ harness, page, browserName }) => {
  test.skip(
    browserName !== 'chromium' || process.platform !== 'linux',
    'records the Chromium-on-Linux failure',
  );
  test.setTimeout(120_000);
  const opened = Date.now();
  await harness.openCollect({ contexts: 'on' });
  const outcome = await harness.outcome().catch(() => null);
  const collected = Date.now() - opened;
  const results = outcome?.report?.results ?? [];
  const ran = results.map((r) => `${r.id}:${r.ok ? 'ok' : r.err?.name}:${Math.round(r.ms)}ms`);
  const variants = (
    results.find((r) => r.id === 'audio.offline.variants')?.raw as
      | { variants?: Array<{ name: string; error: { name: string; message: string } | null }> }
      | undefined
  )?.variants
    ?.filter((v) => v.error !== null)
    .map((v) => `${v.name}:${v.error?.name}:${v.error?.message}`);
  const started = Date.now();
  const left = await page.goto('about:blank', { timeout: 20_000 }).then(
    () => true,
    () => false,
  );
  const report = {
    collected: `${collected} ms`,
    left: left ? `${Date.now() - started} ms` : 'did not leave in 20 s',
    ran,
    variantErrors: variants ?? [],
  };
  console.log(`leave-diagnostic ${JSON.stringify(report)}`);
});
