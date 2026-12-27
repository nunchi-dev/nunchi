import type { Page } from '@playwright/test';
import { expect, test } from '../harness.js';
import { collectDirect, FIXTURE } from '../w2.js';

interface PngVariant {
  readonly name: string;
  readonly pngSha256?: string | null;
}
interface PngCoreEntry {
  readonly name: string;
  readonly sha256: string | null;
  readonly extraChunks: readonly string[] | null;
}
interface PngRaw {
  readonly variants: readonly PngVariant[];
  readonly pngCore: readonly PngCoreEntry[];
}

/** Serves `https://<host>/…` from the test server, so the page runs in a secure site of its own. */
async function openOn(page: Page, host: string, baseURL: string): Promise<void> {
  await page.route(`https://${host}/**`, async (route) => {
    const url = new URL(route.request().url());
    const response = await route.fetch({ url: `${baseURL}${url.pathname}${url.search}` });
    await route.fulfill({ response });
  });
  await page.goto(`https://${host}${FIXTURE}`);
}

async function collect(page: Page, host: string, baseURL: string, id: string): Promise<PngRaw> {
  await openOn(page, host, baseURL);
  const [result] = await collectDirect<PngRaw>(page, [id]);
  expect(result?.error).toBeNull();
  return result?.raw as PngRaw;
}

const pngs = (raw: PngRaw) => raw.variants.filter((v) => typeof v.pngSha256 === 'string');

for (const id of ['render.canvas2d', 'render.webgl-image']) {
  test(`${id}: one core per PNG, the same whatever chunk the browser adds`, async ({
    browser,
    browserName,
    baseURL,
  }) => {
    // Two sessions on two sites: Firefox's canvas randomization keys its deBG chunk on both.
    const first = await browser.newContext({ ignoreHTTPSErrors: true });
    const second = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      const a = await collect(await first.newPage(), 'a.test', baseURL as string, id);
      const b = await collect(await second.newPage(), 'b.test', baseURL as string, id);
      for (const raw of [a, b]) {
        expect(raw.pngCore.map((entry) => entry.name)).toEqual(pngs(raw).map((v) => v.name));
        for (const entry of raw.pngCore) expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
      expect(a.pngCore.map((e) => e.sha256)).toEqual(b.pngCore.map((e) => e.sha256));
      // Firefox in the container creates no WebGL context: render.webgl-image then has no PNG.
      if (browserName === 'firefox' && pngs(a).length > 0) {
        // The PNGs differ by their deBG chunk; the cores do not.
        for (const entry of [...a.pngCore, ...b.pngCore])
          expect(entry.extraChunks).toEqual(['deBG']);
        expect(pngs(a).map((v) => v.pngSha256)).not.toEqual(pngs(b).map((v) => v.pngSha256));
      } else if (browserName !== 'firefox') {
        expect(pngs(a).map((v) => v.pngSha256)).toEqual(pngs(b).map((v) => v.pngSha256));
      }
    } finally {
      await first.close();
      await second.close();
    }
  });
}
