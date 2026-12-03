import type { RunReport } from '../../../src/core/types.js';
import { expect, test } from '../harness.js';

interface VariantRecord {
  readonly name: string;
  readonly error: { readonly name: string; readonly message: string } | null;
}

/**
 * The W1 smoke run, but in a browser started for this test alone. A cold browser initialises its
 * font lists, GL and media stacks during the run, so every T1 collector competes hardest for the
 * one main thread here (3–8 s of work in Firefox for the whole set): a timeout or a per-item guard
 * tuned on a warm browser cuts healthy runs. Every collector must settle on its own, and
 * audio.offline.variants must not lose its variants to its deadline.
 */
test('every registered T1 collector settles in a cold browser, and A2 keeps its variants', async ({
  playwright,
  browserName,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const browser = await playwright[browserName].launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${baseURL}/harness.html`);
    await page.waitForFunction(() => window.__nunchiSdk !== undefined);
    const report: RunReport = await page.evaluate(() => {
      const sdk = window.__nunchiSdk;
      if (!sdk) throw new Error('SDK not loaded');
      return sdk.runCollectors(sdk.collectors, {
        env: sdk.currentEnvironment(),
        context: 'window',
        consentTier: 'T1',
        grantedPermissions: [],
      });
    });
    expect(report.results.length).toBeGreaterThan(0);
    for (const result of report.results) {
      expect(result.ok, `${result.id}: ${JSON.stringify(result.err)}`).toBe(true);
    }
    const variants = report.results.find((r) => r.id === 'audio.offline.variants');
    if (variants) {
      // Every variant starts at once, so a deadline too short for the contention cuts all of
      // them together (a 1 s one did, in Firefox). One graph may still stall in the engine
      // itself (Chromium's HRTF database under CPU load); the record then keeps its error.
      const raw = variants.raw as { variants: VariantRecord[] };
      const timedOut = raw.variants.filter((v) => v.error?.name === 'TimeoutError');
      expect(timedOut.length, JSON.stringify(timedOut)).toBeLessThanOrEqual(1);
    }
  } finally {
    await browser.close();
  }
});
