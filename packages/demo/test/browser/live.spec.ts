import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { CATALOG_V1, generate } from '@nunchi/css-probes';
import { type BrowserContext, test as base, expect, type Page, type Route } from '@playwright/test';
import { ADMIN, API, DEMO, PROBE_ZONE, SAME_ORIGIN_FILES } from './addresses.mjs';

// The page as a visitor sees it: the built demo runs the real SDK against the real capture server
// (stack.mjs), and shows what the server made of it. Nothing leaves this machine.

const test = base.extend({
  // A browser of its own for each test, and with it connections of its own: the captures of a
  // connection go with the visit that deletes them, and a later visit on the same connection would
  // have no network part.
  context: async ({ playwright, browserName }, use) => {
    const browser = await playwright[browserName].launch();
    const context = await browser.newContext();
    await use(context);
    // Closed on its own: that is when a failed test's trace of the page is saved.
    await context.close();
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
/** The page has stopped asking for the analysis, which is not there (or the server is busy). */
const settled = (page: Page) =>
  expect(status(page)).toHaveText(/^(Not analysed yet|Some results did not arrive)/, {
    timeout: 60_000,
  });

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

/** The texts of everything that the page says it sent. */
async function sentTexts(page: Page): Promise<Record<string, unknown>[]> {
  for (const details of await page.locator('#sent details').all()) {
    await details.evaluate((element: HTMLDetailsElement) => {
      element.open = true;
    });
    // The page lays a text out when it is opened.
    await expect(details.locator('pre')).not.toBeEmpty();
  }
  const texts = await page.locator('#sent pre').allTextContents();
  return texts.map((text) => JSON.parse(text));
}

/** The payload that the page says it sent. */
async function payloadOf(page: Page): Promise<Payload> {
  const payloads = (await sentTexts(page)).filter((json) => 'payloadId' in json);
  return payloads.at(-1) as unknown as Payload;
}

/** The session's bundle on the server; null when the server has none. */
async function bundleOf(sid: string): Promise<string | null> {
  const answer = await fetch(`${ADMIN}/admin/v1/bundles/${sid}`);
  const text = Buffer.from(await answer.arrayBuffer()).toString('latin1');
  return answer.ok ? text : null;
}

/**
 * The session's analysis, as the analysis worker would hand it in: again whenever there is newer
 * evidence, such as a connection of a reload. `page` is one of the visit.
 */
async function analyse(
  page: Page,
  sid: string,
  outcome: 'not-detected' | 'suspected' = 'not-detected',
): Promise<void> {
  const suite = 'live-test-v1';
  const clean = { confidence: null, evidence: [], labels: [], outcome };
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
      if (!answer.ok) return `${answer.status} ${await answer.text()}`;
      // An upload is accepted also when there is evidence that no bundle holds yet.
      return page.evaluate(async (api) => {
        const report = await fetch(`${api}/v1/report`, { credentials: 'include' });
        return (await report.json()).analysis;
      }, API);
    })
    .toBe('current');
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
  // The SDK's scripts for other contexts are files of the page (vite.config.ts): they run. One that
  // is blocked looks like one that a busy machine was too slow for, so only another visit can tell.
  const ran = new Set<string>();
  const ranIn = ({ signals }: Payload) => {
    for (const { ctx, ok } of signals) if (ok) ran.add(ctx);
    return ['worker', 'iframe'].every((ctx) => ran.has(ctx));
  };
  for (let visits = 1; !ranIn(payload) && visits < 3; visits++) {
    const visitor = await context.browser()?.newContext();
    const visit = await visitor?.newPage();
    if (!visit) break;
    await visit.goto('/');
    await read(visit);
    ranIn(await payloadOf(visit));
    await visitor?.close();
  }
  expect([...ran]).toEqual(expect.arrayContaining(['worker', 'iframe']));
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
  await page.reload();
  await expect
    .poll(
      async () => {
        // Each time the visit has newer evidence.
        await analyse(page, payload.sid);
        return status(page).textContent();
      },
      { timeout: 60_000 },
    )
    .toBe('All results are in.');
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

test('an analysis from before this page sent its values is not taken for theirs', async ({
  page,
}) => {
  await page.goto('/');
  await read(page);
  await analyse(page, (await payloadOf(page)).sid);
  await expect(page.locator('#verdicts .verdict-not-detected')).toHaveCount(3, {
    timeout: 30_000,
  });
  // Another zoom: an environment that the server has no values from. And the page is not one that
  // was loaded again right after it had sent its values.
  await page.evaluate(() => localStorage.clear());
  await page.addInitScript(() => {
    Object.defineProperty(window, 'devicePixelRatio', { get: () => 1.75 });
  });
  await page.reload();
  await read(page);
  // The server still has the analysis of the values from before, and says so.
  const waits = async () => {
    await expect(status(page)).toContainText('Still working on: Verdicts');
    await expect(page.locator('#verdicts .verdict-not-detected')).toHaveCount(0);
  };
  await waits();
  const { sid } = await payloadOf(page);
  // Nor by a page that was loaded right afterwards, and sends nothing itself.
  await page.reload();
  await expect(sent(page)).toHaveText(/^Your browser’s values were sent a moment ago/);
  await waits();
  await analyse(page, sid, 'suspected');
  await expect(page.locator('#verdicts .verdict-suspected')).toHaveCount(3);
  await expect(status(page)).toHaveText('All results are in.');
});

test('what was sent opens at once', async ({ page }) => {
  await page.goto('/');
  await read(page);
  const took = await page.evaluate(async () => {
    const details = [...document.querySelectorAll<HTMLDetailsElement>('#sent details')].at(-1);
    const summary = details?.querySelector('summary');
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const opened: number[] = [];
    for (let i = 0; i < 3; i++) {
      const at = performance.now();
      summary?.click();
      do await frame();
      while (!details?.querySelector('pre')?.textContent);
      await frame();
      opened.push(performance.now() - at);
      summary?.click();
      await frame();
    }
    const lines = details?.querySelector('pre')?.textContent?.split('\n').length ?? 0;
    return { lines, opened };
  });
  // Of the whole payload, which takes seconds when it is laid out badly.
  expect(took.lines).toBeGreaterThan(5000);
  expect(Math.min(...took.opened)).toBeLessThan(1000);
});

test('a browser that blocks all cookies still shows the page', async ({
  playwright,
  browserName,
}) => {
  test.skip(browserName !== 'firefox', 'its BroadcastChannel throws then');
  const browser = await playwright.firefox.launch({
    firefoxUserPrefs: { 'network.cookie.cookieBehavior': 2 },
  });
  try {
    const page = await browser.newPage();
    const problems = watch(page);
    await page.goto('/');
    await expect(status(page)).toHaveText(
      'The results could not be loaded. Reload the page to try again.',
    );
    await expect(page.locator('#sent .sent-status')).toHaveText('Nothing has been sent yet.');
    expect(problems).toEqual([]);
  } finally {
    await browser.close();
  }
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
  // Deleting needs the page's own origin on the server's list. A poll that is answered before the
  // deletion would have the page say less (closeVisit).
  await settled(page);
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

test.describe('two tabs opened at the same time', () => {
  /** The sessions that the server opened, and those that its reports named last. */
  function sessionsOf(page: Page) {
    const seen = { opened: [] as string[], reported: '' };
    page.on('response', async (response) => {
      const { pathname } = new URL(response.url());
      const isSession = pathname === '/session' && response.request().method() === 'POST';
      const isReport = pathname === '/v1/report' && response.request().method() === 'GET';
      if (!response.ok() || !(isSession || isReport)) return;
      const json = await response.json().catch(() => null);
      if (isSession && json) seen.opened.push(json.sid);
      if (isReport && json) seen.reported = json.sessionId;
    });
    return seen;
  }

  /** Both tabs have come to an end, and one of them sent the values. */
  async function bothRead(pages: readonly Page[]) {
    const sender = /^The server confirmed that it got/;
    const said = /^(The server confirmed that it got|Your browser’s values were sent a moment ago)/;
    for (const page of pages) await expect(sent(page)).toHaveText(said, { timeout: 60_000 });
    const senders = [];
    for (const page of pages)
      if (sender.test((await sent(page).textContent()) ?? '')) senders.push(page);
    return senders;
  }

  test('share one visit', async ({ page, context }) => {
    const other = await context.newPage();
    const seen = [sessionsOf(page), sessionsOf(other)];
    await Promise.all([page.goto('/'), other.goto('/')]);
    const [sender] = await bothRead([page, other]);
    expect(new Set(seen.flatMap(({ opened }) => opened)).size).toBe(1);
    const { sid } = await payloadOf(sender as Page);
    expect(await bundleOf(sid)).toContain('client/payloads/');
    await page.locator('#trust-delete').click();
    await page.locator('#trust-delete-confirm').click();
    await expect(page.locator('#trust-ended')).toBeVisible();
    expect(await bundleOf(sid)).toBeNull();
  });

  test('leave nothing behind that neither can delete, also without locks', async ({
    page,
    context,
    playwright,
  }) => {
    // No lock keeps the two `POST /session` apart: both reach the server without a cookie.
    await context.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'locks', { get: () => undefined });
    });
    const reported = context.waitForEvent(
      'response',
      (response) => response.url() === `${API}/v1/report` && response.ok(),
    );
    // The test sends them itself: a browser may add a cookie that came meanwhile.
    const openSession = async () => {
      const api = await playwright.request.newContext({ ignoreHTTPSErrors: true });
      const answer = await api.post(`${API}/session`, {
        headers: { origin: DEMO, 'content-type': 'application/json' },
      });
      const { cookies } = await api.storageState();
      const opened = { status: answer.status(), body: await answer.text(), cookies };
      await api.dispose();
      return opened;
    };
    const posts: Route[] = [];
    await context.route('**/session', async (route) => {
      if (route.request().method() !== 'POST' || posts.length === 2) return route.continue();
      posts.push(route);
      if (posts.length < 2) return;
      const answers = await Promise.all([openSession(), openSession()]);
      for (const [i, { status, body, cookies }] of answers.entries()) {
        // The second one's cookie comes when the first tab has a report of its own session.
        if (i === 1) await reported;
        await context.addCookies(cookies);
        await posts[i]?.fulfill({
          status,
          contentType: 'application/json',
          headers: {
            'access-control-allow-origin': DEMO,
            'access-control-allow-credentials': 'true',
          },
          body,
        });
      }
    });
    const other = await context.newPage();
    const seen = [sessionsOf(page), sessionsOf(other)];
    await Promise.all([page.goto('/'), other.goto('/')]);
    const senders = await bothRead([page, other]);
    const opened = new Set(seen.flatMap((tab) => tab.opened));
    expect(opened.size, 'the tabs got a session each at first').toBe(2);
    const { sid } = await payloadOf(senders[0] as Page);
    expect(seen.map(({ reported }) => reported)).toEqual([sid, sid]);
    for (const other of opened) {
      const bundle = (await bundleOf(other)) ?? '';
      expect(bundle.includes('client/payloads/'), other).toBe(other === sid);
    }
    await page.locator('#trust-delete').click();
    await page.locator('#trust-delete-confirm').click();
    await expect(page.locator('#trust-ended')).toBeVisible();
    expect(await bundleOf(sid)).toBeNull();
  });
});

test('a deletion that fails stops the other tabs too', async ({ page, context }) => {
  // This tab is sending what it read, and the other one waits for that.
  await page.route('**/collect', () => undefined);
  await context.route('**/v1/report', async (route) => {
    if (route.request().method() === 'DELETE') await route.abort();
    else await route.continue();
  });
  const requests = requestsOf(context);
  await page.goto('/');
  await expect.poll(() => requests.to('/collect'), { timeout: 60_000 }).toBe(1);
  const other = await context.newPage();
  await other.goto('/');
  await expect(sent(other)).toContainText('Your browser is being read');
  await page.locator('#trust-delete').click();
  await page.locator('#trust-delete-confirm').click();
  await expect(page.locator('.trust [role=status]')).toContainText('no confirmation');
  for (const tab of [page, other])
    await expect(sent(tab)).toHaveText(
      'This page has stopped: it sends nothing more about your browser.',
    );
  await expect(other.locator('.trust [role=status]')).toContainText(
    'You asked in another tab to delete this visit',
  );
  // The other tab had taken over half a second after this one stopped.
  await other.waitForTimeout(4000);
  expect(requests.to('/plan')).toBe(1);
  expect(requests.to('/collect')).toBe(1);
});

test('a deletion in one tab ends the visit in the others', async ({ page, context }) => {
  await page.goto('/');
  await read(page);
  // This tab has stopped asking for the report, so only the other one can tell it.
  await settled(page);
  const other = await context.newPage();
  await other.goto('/');
  // The other tab shows the same visit, without reading the browser all over again.
  await expect(other.locator('#browser .user-agent')).toBeVisible({ timeout: 60_000 });
  await expect(sent(other)).toHaveText(
    /^(Your browser’s values were sent a moment ago|The server already had)/,
    { timeout: 30_000 },
  );
  // A poll that is answered before the deletion would have the page say less (closeVisit).
  await settled(other);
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
  await settled(page);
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
  async function withProbes(
    page: Page,
    probes: Readonly<Record<string, unknown>>,
    { stylesheetMs = 0 } = {},
  ) {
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
    let copies = 0;
    await page.route('**/cp/**', async (route) => {
      const { pathname } = new URL(route.request().url());
      answered.push(pathname);
      const headers = { 'access-control-allow-origin': '*' }; // like the capture server
      if (!pathname.endsWith('/s.css'))
        return route.fulfill({ headers, contentType: 'image/gif', body: GIF });
      // The page and the frame ask for it at the same time here. Over the network, Chromium has the
      // frame wait for the page's answer.
      copies += 1;
      await new Promise((resolve) => setTimeout(resolve, copies * stylesheetMs));
      return route.fulfill({ headers, contentType: 'text/css', body: stylesheet });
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

  const CSS = 'cp/n_live-hw5tdx2kcm4pr7nb/1';
  /** Loaded in every browser: an image, a font, and one from the probe frame. */
  const CONTROLS = [0, 1, 206].map((bit) => `/${CSS}/h/${bit}`);

  test('run before the payload goes out, as the policy allows them', async ({
    page,
    browserName,
  }) => {
    const problems = watch(page);
    const answered = await withProbes(page, {
      iceServers: [{ urls: ['stun:127.0.0.1:34781'] }],
      resolverProbeUrl: RESOLVER,
      cssProbeStylesheetUrl: `${CSS}/s.css`,
    });
    await page.goto('/');
    await read(page);
    expect(answered.filter((what) => what === RESOLVER)).toHaveLength(1);
    expect(answered).toContain(`/${CSS}/s.css`);
    const hits = answered.filter((what) => /\/h\/\d+$/.test(what));
    expect(hits.length).toBeGreaterThan(20);
    expect(hits).toEqual(expect.arrayContaining(CONTROLS));
    expect(answered.indexOf('payload')).toBeGreaterThan(answered.lastIndexOf(hits.at(-1) ?? ''));
    expect(problems).toEqual([]);
    // Nothing of them stays in the page.
    await expect(page.locator('.ncp')).toHaveCount(0);

    // The visitor sees that they ran, and what media.ice gathered. (Firefox lists only some of the
    // loads here, where the stylesheet has another origin than the page.)
    const webrtc = await page.evaluate(() => typeof RTCPeerConnection === 'function');
    await expect(page.locator('#sent summary').nth(1)).toHaveText(
      /^Test connections the server asked for \(your browser lists \d+\)$/,
    );
    await expect(page.locator('#sent')).toContainText(
      'each of those loads tells the server that answer',
    );
    const shown = (await sentTexts(page)).find((json) => 'cssProbeUrls' in json);
    const urls = (shown?.cssProbeUrls ?? []) as string[];
    const paths = urls.map((url) => new URL(url).pathname);
    expect(paths[0]).toBe(`/${CSS}/s.css`);
    if (browserName === 'firefox') expect(hits).toEqual(expect.arrayContaining(paths.slice(1)));
    else expect(new Set(paths.slice(1))).toEqual(new Set(hits));
    expect(shown?.resolverProbeUrl).toBe(RESOLVER);
    expect(shown?.iceServers).toEqual(webrtc ? ['stun:127.0.0.1:34781'] : undefined);
    const ice = (await payloadOf(page)).signals.find(({ id }) => id === 'media.ice');
    if (webrtc) expect(ice?.raw).toMatchObject({ iceServers: ['stun:127.0.0.1:34781'] });
  });

  test('all arrive when the stylesheet is slow, which the frame loads as well', async ({
    page,
  }) => {
    const answered = await withProbes(
      page,
      { cssProbeStylesheetUrl: `${CSS}/s.css` },
      { stylesheetMs: 700 },
    );
    await page.goto('/');
    await read(page);
    const before = answered.slice(0, answered.indexOf('payload'));
    expect(before).toEqual(expect.arrayContaining(CONTROLS));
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
      // Nor does the page say that they ran.
      await expect(page.locator('#sent summary', { hasText: 'Test connections' })).toHaveCount(0);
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
      await settled(page);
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
