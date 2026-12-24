import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type APIRequestContext,
  type APIResponse,
  test as base,
  expect,
  type Page,
  request,
} from '@playwright/test';
import { VERDICT_KINDS, type VisitorReport } from '../../src/data/model.js';
import { errorsOf, validateVisitorReport } from '../schemas.js';
import { type Chain, startChain } from './chain.js';
import { type Payload, payloadOf, read, status } from './page.js';

// The whole chain, with all its real parts: the SDK reads a browser and sends what it finds to the
// capture server, the analysis worker takes the server's bundle and hands in its analysis, and the
// page shows the report that the server makes of all this.

/** A visitor without a browser: the test sends what one would. */
class Visitor {
  constructor(private readonly api: APIRequestContext) {}

  async send(payload: Payload & { readonly planId?: string }): Promise<void> {
    const { sid, nonce } = await this.ask('post', '/session');
    const { planId: _, ...values } = payload; // the plan was another session's
    await this.ask('post', '/collect', { ...values, sid, nonce, payloadId: randomUUID() });
  }

  async contribute(contribute: boolean): Promise<void> {
    const { contributing } = await this.ask('put', '/v1/report/contribution', { contribute });
    expect(contributing).toBe(contribute);
  }

  async delete(): Promise<void> {
    await this.ask('delete', '/v1/report');
  }

  /** The report, once the analysis is there. */
  async report(): Promise<VisitorReport> {
    for (;;) {
      const report = await this.ask('get', '/v1/report');
      if (report.analysis === 'current') return report;
      await sleep(400);
    }
  }

  private async ask(method: 'delete' | 'get' | 'post' | 'put', path: string, data?: object) {
    // The SDK's own requests are same-origin fetches, and a browser marks them so (rules-v2 R41).
    const headers = {
      'content-type': 'application/json',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
    };
    let answer: APIResponse;
    do {
      answer = await this.api[method](path, { headers, ...(data && { data }) });
      // A server on a busy machine may find that its visitors take too much of its time.
      if (answer.status() === 429) await sleep(1000 * Number(answer.headers()['retry-after']));
    } while (answer.status() === 429);
    expect(answer.ok(), `${method} ${path}: ${answer.status()} ${await answer.text()}`).toBe(true);
    return answer.json();
  }
}

interface Fixtures {
  readonly chain: Chain;
  readonly visitor: () => Promise<Visitor>;
}

const test = base.extend<Fixtures>({
  // The browser's own: that of the projects' devices names an operating system that may be another.
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads from it what a fixture needs.
  userAgent: async ({}, use) => use(undefined),
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads from it what a fixture needs.
  chain: async ({}, use, { parallelIndex }) => {
    const chain = await startChain(parallelIndex);
    await use(chain);
    await chain.stop();
    expect(chain.trouble()).toEqual([]);
  },
  visitor: async ({ chain }, use) => {
    const opened: APIRequestContext[] = [];
    await use(async () => {
      const api = await request.newContext({
        baseURL: chain.origin,
        extraHTTPHeaders: { origin: chain.origin },
        ignoreHTTPSErrors: true,
      });
      opened.push(api);
      return new Visitor(api);
    });
    for (const api of opened) await api.dispose();
  },
});

/** Opens the page. Returns the report, once the page shows all of it. */
async function reportOn(page: Page, { origin }: Chain): Promise<VisitorReport> {
  await page.goto(`${origin}/`);
  await read(page);
  await expect(status(page)).toHaveText('All results are in.', { timeout: 30_000 });
  const report = await page.evaluate(async () => (await fetch('/v1/report')).json());
  expect(validateVisitorReport(report), errorsOf(validateVisitorReport)).toBe(true);
  expect(report.analysis).toBe('current');
  return report;
}

test('a visitor sees what the analysis made of the visit', async ({ page, chain }) => {
  const report = await reportOn(page, chain);

  // The verdicts. One of them is certain: this browser says that a program drives it.
  expect(await page.evaluate(() => navigator.webdriver)).toBe(true);
  expect(report.verdicts?.bot.outcome).toBe('detected');
  expect(report.verdicts?.bot.labels).toContain('webdriver');
  const verdicts = page.locator('#verdicts .verdict');
  await expect(verdicts).toHaveCount(VERDICT_KINDS.length);
  for (const [i, kind] of VERDICT_KINDS.entries())
    await expect(verdicts.nth(i)).toContainClass(`verdict-${report.verdicts?.[kind].outcome}`);
  await expect(verdicts.nth(VERDICT_KINDS.indexOf('bot'))).toContainText('WebDriver automation');

  // The fingerprints of other services, from what the browser sent and from its connection.
  const fingerprints = new Map(report.adapters?.map(({ id, value }) => [id, value]));
  expect(fingerprints.get('thumbmarkjs-v1')).toMatch(/^[0-9a-f]{32}$/);
  expect(fingerprints.get('clientjs-v1')).toMatch(/^\d+$/);
  expect(fingerprints.get('ja4-v1')).toMatch(/^t13d\d{4}h2_/);
  const adapters = page.locator('#adapters .adapter');
  await expect(adapters).toHaveCount(fingerprints.size);
  for (const [i, value] of [...fingerprints.values()].entries())
    if (value !== null) await expect(adapters.nth(i)).toContainText(value);

  // Nobody has contributed, so there is nobody to compare the visitor with.
  expect(report.uniqueness).toBeNull();
  await expect(page.locator('#uniqueness')).toContainText('Not enough contributions yet');

  // The server's probes ran, too.
  await expect(page.locator('#sent')).toContainText('Test connections the server asked for');
});

test.describe('the dataset', () => {
  // The visitors below connect from this process, as no Chromium does: theirs would be automation.
  test.skip(({ browserName }) => browserName !== 'firefox', 'one engine is enough');

  /**
   * The values of this browser, in which nothing tells of a test: nobody is compared with
   * automation. They are of a machine with `more` processors than this one has, and without the
   * images and sounds, which are nearly all of their size.
   */
  function valuesOf(payload: Payload, more: number): Payload {
    const tells = ['ext.automation', 'render.webgl-params']; // the GPU may be software
    const signals = payload.signals.filter(
      ({ id, blobRefs = [] }) => !tells.includes(id) && blobRefs.length === 0,
    );
    const text = JSON.stringify({ ...payload, blobs: [], signals });
    const values: Payload = JSON.parse(text.replaceAll('"webdriver":true', '"webdriver":false'));
    for (const { id, raw } of values.signals)
      if (id === 'env.hardware')
        (raw as { hardwareConcurrency: number }).hardwareConcurrency += more;
    return values;
  }

  test('compares a visitor with ten others or more, while they contribute', async ({
    page,
    browser,
    chain,
    visitor,
  }) => {
    test.slow();
    await page.goto(`${chain.origin}/`);
    await read(page);
    const payload = await payloadOf(page);

    // Three of the eleven have the same browser, and each of the others has one of its own.
    const contributors: Visitor[] = [];
    for (const more of [0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]) {
      const contributor = await visitor();
      await contributor.send(valuesOf(payload, more));
      await contributor.contribute(true);
      contributors.push(contributor);
    }
    /** What a visitor is told who comes now, with the browser of the three. */
    const uniqueness = async () => {
      const another = await visitor();
      await another.send(valuesOf(payload, 0));
      const report = await another.report();
      expect(report.verdicts?.bot).toMatchObject({ evidence: [], outcome: 'not-detected' });
      return report.uniqueness;
    };
    // The worker looks for contributions every five seconds.
    const soon = { timeout: 60_000, intervals: [1000] };
    await expect.poll(async () => (await uniqueness())?.sampleSize, soon).toBe(11);
    expect(await uniqueness()).toMatchObject({ matches: 3, oneIn: 3 });

    // This browser is like none of theirs: it says that a program drives it.
    const context = await browser.newContext();
    const further = await context.newPage();
    const found = (await reportOn(further, chain)).uniqueness;
    expect(found).toMatchObject({
      cohorts: [
        {
          os: found?.os,
          sampleSize: 11,
          shareUnique: expect.closeTo(8 / 11),
          simpson: expect.closeTo((3 * 2) / (11 * 10)),
        },
      ],
      dataset: { label: 'Nunchi research dataset', origin: 'opt-in' },
      fingerprint: 'browserFP',
      matches: 0,
      oneIn: 12,
      sampleSize: 11,
    });
    const rarity = new Map(found?.rarestSignals.map(({ signal, oneIn }) => [signal, oneIn]));
    expect(rarity.get('env.navigator'), 'shared with nobody').toBe(12);
    expect(rarity.get('env.hardware'), 'shared with three').toBe(3);
    expect(rarity.get('engine.math'), 'shared with all').toBe(1);
    const section = further.locator('#uniqueness');
    await expect(section.locator('.hero-figure')).toHaveText('1 in 12');
    await expect(section.locator('.hero-sentence')).toHaveText(
      /^None of the 11 \w+ browsers in the sample has exactly your fingerprint\.$/,
    );
    await context.close();

    // Nine are too few.
    await contributors[0]?.contribute(false);
    await contributors[1]?.delete();
    await expect.poll(uniqueness, soon).toBeNull();
  });
});
