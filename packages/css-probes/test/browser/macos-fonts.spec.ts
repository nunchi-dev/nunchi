import { expect, test } from '@playwright/test';
import { catalog, ProbeServer } from './probe-server.js';

// local() matches a face's full or PostScript name only (review round 1, css-probes-1). The macOS
// entries of the catalog can only be checked where the fonts are: this spec runs on the macOS CI
// runner, where every one of them ships with the system.
const MACOS = [
  'menlo',
  'helvetica-neue',
  'gill-sans',
  'apple-sd-gothic-neo',
  'hiragino-sans',
  'pingfang-sc',
];

test.skip(process.platform !== 'darwin', 'the macOS font probes need macOS and its fonts');

let server: ProbeServer;
test.beforeAll(async () => {
  server = await ProbeServer.start();
});
test.afterAll(async () => {
  await server.close();
});

test('every macOS font probe reads as installed', async ({ page }) => {
  for (const font of MACOS) {
    expect(
      catalog.bits.some((b) => b.id === `font.local.${font}`),
      `${font} is in the catalog`,
    ).toBe(true);
  }
  const r = await server.read(page);
  expect(r.controlsLoaded, 'controls loaded').toBe(true);
  expect(r.canaryHits).toEqual([]);
  const missing = MACOS.filter((f) => r.values?.[`font.local.${f}`] !== true);
  expect(missing, 'macOS fonts that local() did not find').toEqual([]);
  // The mechanism is live: a Windows-only font still loads its fallback URL.
  expect(r.values?.['font.local.leelawadee-ui']).toBe(false);
});
