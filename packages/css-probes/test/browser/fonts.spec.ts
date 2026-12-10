import { type Browser, expect, test } from '@playwright/test';
import { CATALOG_V1 } from '../../src/catalog-v1.js';
import type { FontProbe } from '../../src/types.js';
import { checkFamily, scanFonts } from '../fontnames.js';
import { ProbeServer, type Reading } from './probe-server.js';

// Every font probe must read as installed exactly when the name tables of the machine running the
// tests say its family is installed (test/fontnames.ts). local() matches a face's full or
// PostScript name only (review round 1, css-probes-1), and browsers differ in which names of a
// variable font they match: Firefox on Windows matches "Segoe UI Variable Text" only until a page
// has used the family "Segoe UI Variable" (review round 3, css-probes-1). So the probes are read
// in a fresh browser, after a page that used every probed family, and on a host page that uses
// them itself.

const fonts: FontProbe[] = CATALOG_V1.groups.flatMap((g) =>
  g.kind === 'font-local' ? g.fonts : [],
);
const scan = scanFonts();
const installed = new Set(
  fonts.filter((f) => checkFamily(f, scan.faces).status !== 'missing').map((f) => f.suffix),
);
// The families a CI runner ships (as in test/fonts.test.ts): a runner whose fonts went missing
// fails instead of checking only that nothing is installed.
const expected = (process.env.NUNCHI_EXPECT_FONT_FAMILIES ?? '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter((s) => s.length > 0);

/** Text in every probed family, as a host page or an earlier page may set it. */
const FAMILIES = fonts
  .map((f) => `<p style="font-family:'${f.family}'">${f.family} 0123 가나다 あいう 中文</p>`)
  .join('');

/** The probes whose reading differs from the name tables. */
function wrong(r: Reading): string[] {
  return fonts.flatMap((f) => {
    const value = r.values?.[`font.local.${f.suffix}`];
    const want = installed.has(f.suffix);
    if (value === want) return [];
    const read = value === undefined ? 'no value' : value ? 'installed' : 'missing';
    return [`${f.suffix}: reads ${read}, name tables say ${want ? 'installed' : 'missing'}`];
  });
}

function expectFonts(r: Reading, when: string) {
  expect(r.controlsLoaded, `controls loaded (${when})`).toBe(true);
  expect(r.canaryHits, `canary loads (${when})`).toEqual([]);
  expect(wrong(r), when).toEqual([]);
}

// Playwright's WebKit outside macOS is not a browser people use, and its local() is not Safari's:
// on Windows it goes through GDI, which matches family names ("Gill Sans" finds "Gill Sans MT")
// and misses full names ("Yu Gothic Regular").
test.skip(
  ({ browserName }) => browserName === 'webkit' && process.platform !== 'darwin',
  'WebKit font matching is checked on macOS only',
);

let server: ProbeServer;
test.beforeAll(async () => {
  server = await ProbeServer.start();
});
test.afterAll(async () => {
  // Not started when every test of the file is skipped.
  await server?.close();
});

test('the runner has the fonts it declares', () => {
  const families = fonts.filter((f) => installed.has(f.suffix)).map((f) => f.family.toLowerCase());
  for (const family of expected) {
    expect(families, `${family} is installed`).toContain(family);
  }
});

test.describe('in a browser of its own', () => {
  // The naming state is per browser process, and another test of the same worker may already have
  // used the families.
  let browser: Browser;
  test.beforeEach(async ({ playwright, browserName, channel, headless, launchOptions }) => {
    browser = await playwright[browserName].launch({
      ...launchOptions,
      ...(channel ? { channel } : {}),
      headless,
    });
  });
  test.afterEach(async () => {
    await browser.close();
  });

  test('font probes read as the name tables say, before and after a page used the families', async () => {
    const page = await browser.newPage();
    expectFonts(await server.read(page), 'fresh browser');
    await page.setContent(`<!doctype html><meta charset="utf-8">${FAMILIES}`);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    expectFonts(await server.read(page), 'after a page used every probed family');
  });

  test('font probes read as the name tables say on a host page that uses the families', async () => {
    const page = await browser.newPage();
    expectFonts(await server.read(page, { html: FAMILIES }), 'host page using the families');
  });
});
