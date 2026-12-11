import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { CATALOG_V1, generate } from '@nunchi/css-probes';
import { type BrowserContext, test as base, expect, type Page } from '@playwright/test';
import { ADMIN, API, DEMO, PROBE_ZONE, SAME_ORIGIN_FILES } from './addresses.mjs';

// The page as a visitor sees it: the built demo runs the real SDK against the real capture server
// (stack.mjs), and shows what the server made of it. Nothing leaves this machine.

const test = base.extend({
  // A browser of its own for each test, and with it connections of its own: the captures of a
  // connection go with the visit that deletes them, and a later visit on the same connection would
  // have no network part.
  context: async ({ playwright, browserName }, use) => {
    const browser = await playwright[browserName].launch();
    await use(await browser.newContext());
    await browser.close();
  },
});

/** The messages of the page's content security policy, and errors in its own scripts. */
function watch(page: Page) {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(`error: ${error.message}`));
  page.on('console', (message) => {
    const text = message.text();
    if (!/content.security.policy|refused to (apply|execute|load)/i.test(text)) return;
    // ext.adblock sets the attributes that block lists match, an `onclick` among them, which the
    // policy must not run.
    if (/event handler|script-src-attr/i.test(text)) return;
    problems.push(text);
  });
  return problems;
}

/** Requests of a browser context, by path, and those that left this machine. */
function requestsOf(context: BrowserContext) {
  const paths: string[] = [];
  const foreign: string[] = [];
  context.on('request', (request) => {
    if (!/^https?:/.test(request.url())) return;
    const { hostname, pathname } = new URL(request.url());
    paths.push(pathname);
    if (hostname !== 'localhost') foreign.push(request.url());
  });
  return { paths, foreign, to: (path: string) => paths.filter((p) => p === path).length };
}

const sent = (page: Page) => page.locator('.sent-status');
const status = (page: Page) => page.locator('.status-line');

/** The reading of the browser is over, and the server confirmed it. */
async function read(page: Page) {
  await expect(sent(page)).toHaveText(/^The server confirmed that it got/, { timeout: 60_000 });
}

interface Payload {
  readonly sid: string;
  readonly mode: string;
  readonly consentLevel: string;
  readonly signals: readonly {
    readonly id: string;
    readonly ctx: string;
    readonly ok: boolean;
    readonly raw?: unknown;
  }[];
  readonly skipped: readonly { readonly id: string; readonly reason: string }[];
}

/** The payload that the page says it sent. */
async function payloadOf(page: Page): Promise<Payload> {
  const texts = await page.locator('#sent pre').allTextContents();
  const payloads = texts.map((text) => JSON.parse(text)).filter((json) => 'payloadId' in json);
  return payloads.at(-1) as Payload;
}

/** The session's analysis, as the analysis worker would hand it in. */
async function analyse(sid: string): Promise<void> {
  const suite = 'live-test-v1';
  const clean = { confidence: null, evidence: [], labels: [], outcome: 'not-detected' };
  // Canonical JSON: members in order, and one line feed.
  const documents: Readonly<Record<string, unknown>> = {
    'derived/fingerprints.json': { algorithms: {}, sessionId: sid, suite },
    'derived/anomalies.json': {
      algorithms: { verdicts: 'verdicts-v1' },
      sessionId: sid,
      suite,
      verdicts: { bot: clean, privacy: clean, spoofing: clean },
    },
    // Too few other browsers to compare with, as on a new deployment.
    'index/uniqueness.json': null,
  };
  // The bundle changes while the session's connections are sealed: then it is analysed again.
  await expect
    .poll(async () => {
      const bundle = await fetch(`${ADMIN}/admin/v1/bundles/${sid}`, { method: 'GET' });
      await bundle.arrayBuffer();
      const form = new FormData();
      for (const [name, document] of Object.entries(documents))
        form.append(name, new Blob([`${JSON.stringify(document)}\n`]), name);
      const basedOn = bundle.headers.get('nunchi-manifest');
      const answer = await fetch(`${ADMIN}/admin/v1/bundles/${sid}/derived?basedOn=${basedOn}`, {
        method: 'PUT',
        body: form,
      });
      return `${answer.status} ${answer.ok ? '' : await answer.text()}`;
    })
    .toBe('200 ');
}

test('visitors see their own browser, network and fingerprints', async ({ page, context }) => {
  const problems = watch(page);
  const requests = requestsOf(context);
  await page.goto('/');
  await read(page);

  // Network: what the capture server saw of this browser's own connection.
  const network = page.locator('#network');
  await expect(network).toContainText('127.0.0.1');
  await expect(network).toContainText(/t13d\d{4}h2_[0-9a-f]{12}_[0-9a-f]{12}/);
  await expect(network).toContainText(/\d+:\d+(;\d+:\d+)*\|\d+\|/);
  const ja4 = /t13d\d{4}h2_[0-9a-f]{12}_[0-9a-f]{12}/.exec(
    (await network.textContent()) ?? '',
  )?.[0];

  // Browser: the values that this browser itself gives.
  const browser = page.locator('#browser');
  const own = await page.evaluate(() => ({
    userAgent: navigator.userAgent,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    languages: navigator.languages.join(', '),
  }));
  await expect(browser.locator('.user-agent')).toContainText(own.userAgent);
  await expect(browser).toContainText(own.timeZone);
  await expect(browser).toContainText(own.languages);
  // Measured everywhere. The GPU and audio parts depend on what the machine's browser has.
  for (const name of [
    'Browser and system',
    'Installed fonts',
    'Canvas drawing',
    'CSS system colours',
  ]) {
    const card = browser.locator('article', { has: page.getByRole('heading', { name }) });
    await expect(card, name).toBeVisible();
    await expect(card.locator('.missing'), name).toHaveCount(0);
  }

  // What was sent: this browser's values at consent tier T1, and nothing above it.
  const payload = await payloadOf(page);
  expect(payload).toMatchObject({ mode: 'full', consentLevel: 'T1' });
  const navigatorRaw = payload.signals.find(({ id }) => id === 'env.navigator')?.raw;
  expect(navigatorRaw).toMatchObject({ userAgent: own.userAgent });
  // The SDK's scripts for other contexts are files of the page (vite.config.ts): they run.
  for (const ctx of ['worker', 'iframe'])
    expect(
      payload.signals.some((signal) => signal.ctx === ctx && signal.ok),
      ctx,
    ).toBe(true);
  const above = payload.skipped.filter(({ reason }) => reason === 'consent').map(({ id }) => id);
  expect(above).toEqual(expect.arrayContaining(['hw.geolocation', 'behavior.keystroke-timing']));
  expect(payload.signals.filter(({ id }) => above.includes(id))).toEqual([]);

  // Without an analysis the page says so: not that there was nothing to find.
  await expect(status(page)).toHaveText(
    'Not analysed yet: Verdicts, Uniqueness, and Fingerprints. Reload the page later to see them.',
    { timeout: 30_000 },
  );
  for (const id of ['verdicts', 'uniqueness', 'adapters'])
    await expect(page.locator(`#${id} .not-ready`)).toContainText('Not analysed yet');

  // With one, the same visit shows the fingerprints, and no figures from too small a sample.
  await analyse(payload.sid);
  await page.reload();
  await expect(status(page)).toHaveText('All results are in.', { timeout: 60_000 });
  await expect(page.locator('#adapters')).toContainText(ja4 as string);
  expect(await page.locator('#adapters li.adapter').count()).toBeGreaterThan(2);
  await expect(page.locator('#verdicts .verdict-not-detected')).toHaveCount(3);
  await expect(page.locator('#uniqueness')).toContainText('Not enough contributions yet');
  await expect(page.locator('#share-copy')).toHaveCount(0);
  // The browser part is still there, although this page load did not send it again.
  await expect(browser.locator('.user-agent')).toContainText(own.userAgent);

  expect(problems).toEqual([]);
  expect(requests.foreign).toEqual([]);
});

test('a page with its API on its own origin works as well', async ({ page, context }) => {
  const problems = watch(page);
  // The capture server's origin, with the page's files in place of its "not found".
  await context.route(
    (url) => url.origin === API && /^\/($|\?|assets\/|favicon)/.test(url.pathname),
    async (route) => {
      const { pathname } = new URL(route.request().url());
      await route.fulfill({
        response: await route.fetch({ url: `${SAME_ORIGIN_FILES}${pathname}` }),
      });
    },
  );
  const requests = requestsOf(context);
  await page.goto(`${API}/`);
  await read(page);
  await expect(page.locator('#network')).toContainText(/t13d\d{4}h2_/);
  await expect(page.locator('#browser .user-agent')).toContainText(
    await page.evaluate(() => navigator.userAgent),
  );
  // Deleting needs the page's own origin on the server's list.
  await page.locator('#trust-delete').click();
  await page.locator('#trust-delete-confirm').click();
  await expect(page.locator('#trust-ended')).toContainText('ended with your deletion');
  expect(requests.paths).toContain('/collect');
  expect(problems).toEqual([]);
  expect(requests.foreign).toEqual([]);
});

test.describe('a visit deleted before it was read', () => {
  async function remove(page: Page) {
    await page.locator('#trust-delete').click();
    await page.locator('#trust-delete-confirm').click();
    await expect(page.locator('#trust-ended')).toBeVisible();
    await expect(sent(page)).toHaveText(
      'This page has stopped: it sends nothing more about your browser.',
    );
  }

  test('sends nothing afterwards, while its plan is on the way', async ({ page, context }) => {
    const requests = requestsOf(context);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/plan', async (route) => {
      await held;
      await route.continue().catch(() => undefined); // the page aborted it
    });
    await page.goto('/');
    await expect.poll(() => requests.to('/plan')).toBeGreaterThan(0);
    await remove(page);
    release();
    await page.waitForTimeout(4000);
    await page.goto('about:blank'); // pagehide, when a beacon would go out
    await page.waitForTimeout(500);
    expect(requests.to('/collect')).toBe(0);
  });

  test('sends nothing afterwards, while its payload is on the way', async ({ page, context }) => {
    const requests = requestsOf(context);
    await page.route('**/collect', () => undefined); // never answered
    await page.goto('/');
    await expect.poll(() => requests.to('/collect'), { timeout: 60_000 }).toBe(1);
    await remove(page);
    await page.waitForTimeout(5000); // longer than the SDK waits before it tries again
    const kept = await page.evaluate(() =>
      [sessionStorage, localStorage].flatMap((storage) =>
        Object.keys(storage).filter((key) => key.startsWith('nunchi:')),
      ),
    );
    expect(kept).toEqual([]);
    await page.goto('about:blank');
    await page.waitForTimeout(500);
    expect(requests.to('/collect')).toBe(1);
  });
});

test('a deletion in one tab ends the visit in the others', async ({ page, context }) => {
  await page.goto('/');
  await read(page);
  // This tab has stopped asking for the report, so only the other one can tell it.
  await expect(status(page)).toHaveText(/^Not analysed yet/, { timeout: 30_000 });
  const other = await context.newPage();
  await other.goto('/');
  // The other tab shows the same visit, without reading the browser all over again.
  await expect(other.locator('#browser .user-agent')).toBeVisible({ timeout: 60_000 });
  await expect(sent(other)).toHaveText(
    /^(Your browser’s values were sent a moment ago|The server already had)/,
    { timeout: 30_000 },
  );
  await other.locator('#trust-delete').click();
  await other.locator('#trust-delete-confirm').click();
  await expect(other.locator('#trust-ended')).toContainText('ended with your deletion');
  await expect(page.locator('#trust-ended')).toContainText('It may have been deleted');
});

test('research mode sends nothing', async ({ page, context }) => {
  const requests = requestsOf(context);
  await page.goto('/');
  const audio = await page.evaluate(() => typeof AudioContext === 'function');
  test.skip(!audio, 'this build of the browser has no Web Audio');
  await read(page);
  // Until the page has stopped asking for the analysis, which is not there.
  await expect(status(page)).toHaveText(/^Not analysed yet/, { timeout: 30_000 });
  const before = [...requests.paths];
  await page.locator('#research-consent').check();
  await page.locator('#research-run').click();
  // The runs, or why this browser's audio did not start.
  await expect(page.locator('#research .research-results, #research [role=alert]')).toBeVisible({
    timeout: 30_000,
  });
  await page.waitForTimeout(500);
  expect(requests.paths).toEqual(before);
});

test.describe('the probes of a plan', () => {
  const GIF = Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64');
  const RESOLVER = `https://n-live-qbz3kfm7xw2pdj4a.r.${PROBE_ZONE}/r.gif?t=h5ry2nw7kd3mq6vb`;

  /** The server's own plan with probes in it, and the probe servers' answers. */
  async function withProbes(page: Page, probes: Readonly<Record<string, unknown>>) {
    const answered: string[] = [];
    await page.route('**/plan', async (route) => {
      const response = await route.fetch();
      const plan = (await response.json()) as { collect: string[] };
      await route.fulfill({
        response,
        json: { ...plan, collect: [...plan.collect, 'media.ice'], probes },
      });
    });
    const { stylesheet } = generate(CATALOG_V1);
    await page.route('**/cp/**', async (route) => {
      const { pathname } = new URL(route.request().url());
      answered.push(pathname);
      const headers = { 'access-control-allow-origin': DEMO };
      if (pathname.endsWith('/s.css'))
        await route.fulfill({ headers, contentType: 'text/css', body: stylesheet });
      else await route.fulfill({ headers, contentType: 'image/gif', body: GIF });
    });
    await page.route(/^https:\/\/[^/]+\.r\.[a-z.]+\.localhost(:\d+)?\//, async (route) => {
      answered.push(route.request().url());
      await route.fulfill({ contentType: 'image/gif', body: GIF });
    });
    await page.route('**/collect', (route) => {
      answered.push('payload');
      return route.continue();
    });
    return answered;
  }

  test('run before the payload goes out, as the policy allows them', async ({ page }) => {
    const problems = watch(page);
    const answered = await withProbes(page, {
      iceServers: [{ urls: ['stun:127.0.0.1:34781'] }],
      resolverProbeUrl: RESOLVER,
      cssProbeStylesheetUrl: 'cp/n_live-hw5tdx2kcm4pr7nb/1/s.css',
    });
    await page.goto('/');
    await read(page);
    expect(answered.filter((what) => what === RESOLVER)).toHaveLength(1);
    expect(answered).toContain('/cp/n_live-hw5tdx2kcm4pr7nb/1/s.css');
    // The three controls load in every browser: an image, a font, and one from the probe frame.
    const hits = answered.filter((what) => /\/h\/\d+$/.test(what));
    expect(hits.length).toBeGreaterThan(20);
    expect(answered.indexOf('payload')).toBeGreaterThan(answered.lastIndexOf(hits.at(-1) ?? ''));
    expect(problems).toEqual([]);
    // Nothing of them stays in the page.
    await expect(page.locator('.ncp')).toHaveCount(0);

    // The visitor sees that they ran, and what media.ice gathered.
    await expect(page.locator('#sent summary').nth(1)).toHaveText(
      'Test connections the server asked for',
    );
    const ice = (await payloadOf(page)).signals.find(({ id }) => id === 'media.ice');
    if (await page.evaluate(() => typeof RTCPeerConnection === 'function'))
      expect(ice?.raw).toMatchObject({ iceServers: ['stun:127.0.0.1:34781'] });
  });

  for (const [where, resolverProbeUrl] of [
    ['another zone', RESOLVER.replace('probe.localhost', 'elsewhere.localhost')],
    ['another port', RESOLVER.replace(':8443', ':8444')],
    ['the port of a source without one', RESOLVER.replace(':8443', '')],
  ] as const) {
    test(`load from nowhere else: ${where}`, async ({ page }) => {
      const answered = await withProbes(page, {
        resolverProbeUrl,
        // And a stylesheet that is not a path below the API's base.
        cssProbeStylesheetUrl: `${API}/cp/n_live-hw5tdx2kcm4pr7nb/1/s.css`,
      });
      await page.goto('/');
      await read(page);
      expect(answered).toEqual(['payload']);
    });
  }
});

test.describe('accessibility', () => {
  const axe = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

  for (const [colorScheme, width] of [
    ['light', 1280],
    ['dark', 375],
  ] as const) {
    test(`has no violations in the ${colorScheme} scheme, ${width} px wide`, async ({
      page,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'the rules read the same page in every engine');
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 800 });
      await page.goto('/');
      await read(page);
      await expect(status(page)).toHaveText(/^Not analysed yet/, { timeout: 30_000 });
      for (const summary of await page.locator('#sent summary').all()) await summary.click();
      await page.evaluate(axe);
      const violations = await page.evaluate(async () => {
        const run = (window as unknown as { axe: typeof import('axe-core') }).axe;
        const results = await run.run(document, {
          runOnly: {
            type: 'tag',
            values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'],
          },
        });
        return results.violations.map(
          ({ id, nodes }) => `${id}: ${nodes.map(({ target }) => target).join(', ')}`,
        );
      });
      expect(violations).toEqual([]);
    });
  }
});
