import { expect, test } from '../harness.js';

test.describe('SDK smoke test', () => {
  test('runs every registered T1 collector without failures or side effects', async ({
    harness,
  }) => {
    await harness.open();
    const report = await harness.run({ consentTier: 'T1' });
    expect(report.results.length).toBeGreaterThan(0);
    for (const result of report.results) {
      expect(result.ok, `${result.id}: ${JSON.stringify(result.err)}`).toBe(true);
      expect(result.ctx).toBe('window');
    }
    await harness.expectClean();
  });

  test('the prompt guard records calls to prompt-capable APIs', async ({ harness, page }) => {
    await harness.open();
    // Fullscreen without user activation is rejected without any UI: a harmless positive control.
    await page.evaluate(() => document.body.requestFullscreen().catch(() => undefined));
    const calls = await harness.promptCalls();
    expect(calls.map((call) => call.api)).toEqual(['Element.prototype.requestFullscreen']);
  });

  test('reads navigator values as exposed by the browser', async ({ harness, page }) => {
    await harness.open();
    const report = await harness.run({ ids: ['env.navigator'] });
    const navigatorResult = report.results.find((r) => r.id === 'env.navigator');
    const userAgent = await page.evaluate(() => navigator.userAgent);
    expect(navigatorResult?.raw).toMatchObject({ userAgent });
    await harness.expectClean();
  });
});
