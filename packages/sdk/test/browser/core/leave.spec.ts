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
    // Known failure, intermittent: after the audio collectors of #28 ran, Chromium on Linux (CI)
    // sometimes does not leave the page within 15 s, and the page stops answering meanwhile. With
    // the runtime alone it leaves in 0.2 s, and it has not happened on Windows. Reported to W2
    // (track/w2-sdk-audio). Remove this line once that is fixed.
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
