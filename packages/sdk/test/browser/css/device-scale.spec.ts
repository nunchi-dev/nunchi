// The geometry of the CSS probes in browsers that lay pages out at a fractional device scale, as
// on a Windows display at 150% or 175%. Playwright's deviceScaleFactor emulation does not reach
// layout, so the browsers are launched at that scale.
import { expect, test } from '../harness.js';
import { GEOMETRY_IDS, recordOf } from './geometry.js';

test.use({
  launchOptions: [
    async ({ browserName }, use) =>
      use(
        browserName === 'firefox'
          ? { firefoxUserPrefs: { 'layout.css.devPixelsPerPx': '1.5' } }
          : {},
      ),
    { scope: 'worker' },
  ],
  // Emulation would override the launched scale; functions, because `undefined` keeps the device's.
  viewport: null,
  deviceScaleFactor: async ({ browserName: _ }, use) => use(undefined),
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
  await harness.open();
  expect(await page.evaluate(() => devicePixelRatio)).toBe(1.5);
  const top = await harness.run({ ids: GEOMETRY_IDS });
  // One wheel notch at 150%. The browser restores the position when the page is loaded again.
  await page.evaluate(() => scrollTo(0, 66.667));
  await page.reload();
  await page.waitForFunction(() => window.__nunchiSdk !== undefined);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(66.667, 2);
  const scrolled = await harness.run({ ids: GEOMETRY_IDS });
  for (const id of GEOMETRY_IDS) {
    expect.soft(recordOf(scrolled, id), id).toEqual(recordOf(top, id));
  }
  await harness.expectClean();
});
