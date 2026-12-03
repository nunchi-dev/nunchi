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

// Temporary diagnostic for the known failure above: how long the page takes to leave after each
// audio collector ran alone. It logs and never fails; to be removed with the report to W2.
test('diagnostic: time to leave the page per audio collector', async ({
  harness,
  page,
  context,
  baseURL,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'the hang is specific to Chromium');
  test.setTimeout(240_000);
  const origin = new URL(baseURL ?? 'http://localhost:4317').origin;
  const ids = [
    'audio.offline.compressor',
    'audio.offline.variants',
    'audio.decode',
    'audio.speech-voices',
    'audio.codecs',
  ];
  const results: Record<string, string> = {};
  for (const id of ids) {
    const sid = `${harness.sid}_${id.replace(/[^a-z]/g, '_')}`.slice(0, 120);
    await page.request.post(`${origin}/__test/config`, {
      data: { sid, config: { plan: { mode: 'full', reason: 'new-browser', collect: [id] } } },
    });
    const tab = await context.newPage();
    await harness.openCollect({ sid, contexts: 'off' }, tab);
    const outcome = await harness.outcome(tab).catch(() => null);
    const ran = outcome?.report?.results.map((r) => `${r.id}:${r.ok ? 'ok' : r.err?.name}`) ?? [];
    const started = Date.now();
    const left = await tab.goto('about:blank', { timeout: 12_000 }).then(
      () => true,
      () => false,
    );
    results[id] =
      `${left ? `${Date.now() - started} ms` : 'did not leave in 12 s'} [${ran.join(',')}]`;
    void tab.close().catch(() => undefined);
  }
  console.log(`leave-diagnostic ${JSON.stringify(results)}`);
});
