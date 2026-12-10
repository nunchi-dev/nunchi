// The geometry of the CSS probes in browsers that lay pages out at a fractional device scale, as
// on a Windows display at 150% or 175%. Playwright's deviceScaleFactor emulation does not reach
// layout, so the browsers are launched at that scale.
import { expect, test } from '../harness.js';
import {
  comparable,
  GEOMETRY_IDS,
  pixelRatio,
  recordOf,
  runWithStyle,
  TINY_SCALING,
} from './geometry.js';

test.use({
  launchOptions: [
    async ({ browserName }, use) =>
      use(
        browserName === 'firefox'
          ? { firefoxUserPrefs: { 'layout.css.devPixelsPerPx': '1.5' } }
          : browserName === 'chromium'
            ? { args: ['--force-device-scale-factor=1.75'] }
            : {},
      ),
    { scope: 'worker' },
  ],
  // Emulation would override the launched scale; functions, because `undefined` keeps the device's.
  viewport: null,
  deviceScaleFactor: async ({ browserName: _ }, use) => use(undefined),
});

test('css: a plain page passes the gate in Chromium at 175%, and a scaled one does not', async ({
  harness,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'only Chromium lays out in device pixels');
  // Review finding sdk-env-css-r5-1: Chromium converts the box back from device pixels in float32,
  // here to 1000.0000610351562 × 100.00000762939453. A gate on exactly 1000 × 100 rejected every
  // record at this scale.
  await harness.open();
  const dpr = await pixelRatio(harness);
  expect(dpr).toBe(1.75);
  const plain = await harness.run({ ids: GEOMETRY_IDS });
  for (const id of GEOMETRY_IDS) {
    const record = recordOf(plain, id);
    expect.soft(comparable(record, dpr), `${id} ${JSON.stringify(record.probeBox)}`).toBe(true);
  }
  for (const css of TINY_SCALING) {
    const scaled = await runWithStyle(harness, css);
    for (const id of GEOMETRY_IDS) {
      expect.soft(comparable(recordOf(scaled, id), dpr), `${id}, ${css}`).toBe(false);
    }
  }
  await harness.expectClean();
});

test('css: a scrolled page gives the records of an unscrolled one in Firefox at 150%', async ({
  harness,
  page,
  browserName,
}) => {
  test.skip(browserName !== 'firefox', 'only Firefox rounds the edges of a rect before its size');
  // Review finding sdk-env-css-r5-2: Firefox rounds the edges of a rect to 1/65536px, so the sizes
  // of probes that moved with the page's scroll position changed with it.
  await page.addInitScript(() => {
    addEventListener('DOMContentLoaded', () => {
      document.body.style.minHeight = '5000px';
    });
  });
  const reload = async () => {
    await page.reload();
    await page.waitForFunction(() => window.__nunchiSdk !== undefined);
  };
  await harness.open();
  expect(await pixelRatio(harness)).toBe(1.5);
  // Firefox looks for a font that has the probes' Hangul in the background: in a browser just
  // launched, the first reading of `math` on Linux is that of another font (509 instead of 531px).
  await harness.run({ ids: GEOMETRY_IDS });
  await reload();
  const top = await harness.run({ ids: GEOMETRY_IDS });
  // One wheel notch at 150%. The browser restores the position when the page is loaded again.
  await page.evaluate(() => scrollTo(0, 66.667));
  await reload();
  await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(66.667, 2);
  const scrolled = await harness.run({ ids: GEOMETRY_IDS });
  for (const id of GEOMETRY_IDS) {
    expect.soft(recordOf(scrolled, id), id).toEqual(recordOf(top, id));
  }
  await harness.expectClean();
});
