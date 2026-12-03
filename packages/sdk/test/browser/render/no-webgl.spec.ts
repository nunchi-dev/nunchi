import type { LaunchOptions } from '@playwright/test';
import type { RunReport } from '../../../src/core/types.js';
import { expect, KNOWN_ENGINE_WARNINGS, test } from '../harness.js';

/**
 * A browser that has the WebGL interface but creates no context: headless Firefox on a Linux
 * machine without GL (the CI runner), a blocklisted driver, or WebGL turned off. A launch switch
 * turns it off here, so the case runs on every OS.
 */
const WITHOUT_WEBGL: Readonly<Record<string, LaunchOptions>> = {
  chromium: { args: ['--disable-3d-apis'] },
  firefox: { firefoxUserPrefs: { 'webgl.disabled': true } },
};

interface ImageVariant {
  readonly name: string;
  readonly rgbaSha256: string | null;
  readonly error: { readonly name: string; readonly message: string } | null;
}

test('every registered T1 collector settles without WebGL, and the WebGL signals record it', async ({
  playwright,
  browserName,
  baseURL,
}) => {
  test.skip(browserName === 'webkit', 'no launch switch turns WebGL off in WebKit');
  test.setTimeout(120_000);
  const browser = await playwright[browserName].launch(WITHOUT_WEBGL[browserName]);
  try {
    const page = await browser.newPage();
    const problems: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' || message.type() === 'warning') problems.push(message.text());
    });
    page.on('pageerror', (error) => problems.push(`${error.name}: ${error.message}`));
    await page.goto(`${baseURL}/harness.html`);
    await page.waitForFunction(() => window.__nunchiSdk !== undefined);
    // The premise: the interface is there, a context is not.
    const premise = await page.evaluate(() => ({
      hasInterface: typeof WebGLRenderingContext === 'function',
      context: document.createElement('canvas').getContext('webgl') === null ? 'none' : 'created',
    }));
    expect(premise).toEqual({ hasInterface: true, context: 'none' });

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
    // render.webgl-image used to reject here, which failed W1's smoke run on the Linux runner.
    for (const result of report.results) {
      expect(result.ok, `${result.id}: ${JSON.stringify(result.err)}`).toBe(true);
    }
    const params = report.results.find((r) => r.id === 'render.webgl-params');
    expect(params?.raw).toMatchObject({
      contextType: null,
      error: null,
      webgl2: null,
      majorPerformanceCaveat: null,
    });
    const image = report.results.find((r) => r.id === 'render.webgl-image');
    // The marker adapters read: no context, as render.webgl-params says with the same member.
    expect(image?.raw).toMatchObject({ contextType: null });
    const variants = (image?.raw as { variants: ImageVariant[] } | undefined)?.variants ?? [];
    expect(variants.map((variant) => variant.name)).toEqual([
      'blend-triangles',
      'thumbmark',
      'thumbmark',
      'thumbmark',
    ]);
    for (const variant of variants) {
      expect(variant.error).toEqual({ name: 'Error', message: 'WebGL is not available' });
      expect(variant.rgbaSha256).toBeNull();
    }
    expect(image?.stableAcrossRuns).toBe(true);
    // Only the engine's own message about the missing context, nothing from the SDK.
    expect(
      problems.filter((text) => !KNOWN_ENGINE_WARNINGS.some((known) => known.test(text))),
    ).toEqual([]);
  } finally {
    await browser.close();
  }
});
