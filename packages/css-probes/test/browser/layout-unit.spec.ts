import { expect, test } from '@playwright/test';
import { ProbeServer } from './probe-server.js';

// Catalog version 2, measure.layout-unit: 192 boxes of calc(1px / 3) are 63px wide where each is
// rounded to 1/64 px (Blink, WebKit) and 64px where it is rounded to 1/60 px (Gecko).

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

for (const scale of [1, 2]) {
  test(`the layout unit reads as the engine's at a device pixel ratio of ${scale}`, async ({
    browser,
  }, info) => {
    const context = await browser.newContext({ deviceScaleFactor: scale });
    const page = await context.newPage();
    const r = await server.read(page);
    await context.close();
    expect(r.controlsLoaded).toBe(true);
    const unit = r.measures.filter((id) => id.startsWith('measure.layout-unit.'));
    expect(unit).toEqual([EXPECTED[info.project.name]]);
  });
}

test('the layout unit reads the same at a page zoom of 125%', async ({ page }, info) => {
  const r = await server.read(page, { css: 'html{zoom:1.25}' });
  expect(r.measures.filter((id) => id.startsWith('measure.layout-unit.'))).toEqual([
    EXPECTED[info.project.name],
  ]);
});
