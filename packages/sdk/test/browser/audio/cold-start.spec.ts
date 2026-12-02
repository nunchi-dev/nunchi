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
 * audio.offline.variants must render every variant the same way in both runs.
 */
test('every registered T1 collector settles in a cold browser, A2 with every variant', async ({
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
      const raw = variants.raw as { variants: VariantRecord[] };
      expect(raw.variants.filter((v) => v.error?.name === 'TimeoutError')).toEqual([]);
      expect(variants.stableAcrossRuns).toBe(true);
    }
  } finally {
    await browser.close();
  }
});
