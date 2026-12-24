import { expect, test } from '@playwright/test';
import { ProbeServer } from './probe-server.js';

// Catalog version 2, measure.layout-unit: 192 boxes of calc(1px / 3) are 63px wide where each is
// rounded to 1/64 px (Blink, WebKit) and 64px where it is rounded to 1/60 px (Gecko). A page zoom
// moves the sum; measure.page-zoom tells such a page, and the layout unit counts only without one.

let server: ProbeServer;
test.beforeAll(async () => {
  server = await ProbeServer.start();
});
test.afterAll(async () => {
  await server.close();
});

const EXPECTED: Record<string, string> = {
  chromium: 'measure.layout-unit.lt-63.5',
  chrome: 'measure.layout-unit.lt-63.5',
  msedge: 'measure.layout-unit.lt-63.5',
  webkit: 'measure.layout-unit.lt-63.5',
  firefox: 'measure.layout-unit.63.5-64.5',
};
const UNZOOMED = 'measure.page-zoom.99.5-120.5';
const group = (measures: string[], name: string) =>
  measures.filter((id) => id.startsWith(`measure.${name}.`));

for (const scale of [1, 2]) {
  test(`the layout unit reads as the engine's at a device pixel ratio of ${scale}`, async ({
    browser,
  }, info) => {
    const context = await browser.newContext({ deviceScaleFactor: scale });
    const page = await context.newPage();
    const r = await server.read(page);
    await context.close();
    expect(r.controlsLoaded).toBe(true);
    expect(group(r.measures, 'page-zoom')).toEqual([UNZOOMED]);
    expect(group(r.measures, 'layout-unit')).toEqual([EXPECTED[info.project.name]]);
  });
}

test('the page zoom reads unzoomed on a page that scrolls and on a narrow one', async ({
  browser,
}) => {
  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 360, height: 640 },
  ]) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    const r = await server.read(page, { html: '<div style="height:4000px"></div>' });
    await context.close();
    expect(group(r.measures, 'page-zoom'), `${viewport.width}px`).toEqual([UNZOOMED]);
  }
});

// The zooms where the sum crosses a bound in some engine (0.67, 0.75, 0.8, 1.33, 1.5, 3) and
// others: on the html element and on the body, which the capture server's markup sits in.
for (const zoom of [0.5, 0.67, 0.75, 0.8, 0.9, 0.95, 1.05, 1.1, 1.25, 1.33, 1.5, 2, 3]) {
  test(`a page zoom of ${zoom} reads as one`, async ({ page }) => {
    for (const element of ['html', 'body']) {
      const r = await server.read(page, { css: `${element}{zoom:${zoom}}` });
      expect(group(r.measures, 'page-zoom'), element).toHaveLength(1);
      expect(group(r.measures, 'page-zoom'), element).not.toEqual([UNZOOMED]);
    }
  });
}
