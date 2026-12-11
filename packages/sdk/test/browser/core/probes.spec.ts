import { createSocket } from 'node:dgram';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import type { NunchiOptions, ProbeReport } from '../../../src/index.js';
import { expect, test } from '../harness.js';

// The probes of a collection plan in a real page: the resolver probe's image, the CSS probes'
// stylesheet with its markup and frame, and the plan's STUN server for media.ice. They end before
// the payload goes out, whose nonce they carry (docs/specs/dedup.md, "Probe parameters").

const RESOLVER =
  'https://n-test-0001-qbz3kfm7xw2pdj4a.r.probe.example.com/r.gif?t=h5ry2nw7kd3mq6vb';
const CSS = 'cp/n_test_0001-hw5tdx2kcm4pr7nb/1/s.css';
const PLAN = { mode: 'full', reason: 'new-browser', collect: ['env.navigator', 'media.ice'] };
const GIF = Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64');

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts collect() with markup of the CSS probes; does not wait for its end. */
async function start(page: Page): Promise<void> {
  await page.evaluate(() => {
    const at = window as unknown as {
      __nunchiOptions: NunchiOptions;
      stop: AbortController;
      probes: ProbeReport | null;
      status: string | null;
    };
    const sdk = window.__nunchiSdk;
    if (!sdk) throw new Error('SDK not loaded');
    Object.assign(at, { stop: new AbortController(), probes: null, status: null });
    void sdk
      .collect({
        ...at.__nunchiOptions,
        collectors: [...sdk.collectors, ...sdk.networkCollectors],
        signal: at.stop.signal,
        onProbes: (report) => {
          at.probes = report;
        },
        cssProbeMarkup: (url) =>
          `<div class="probes"><i id="probe-a">aaaa</i><button>Probe</button><input type="file">` +
          `<iframe srcdoc="<link rel=stylesheet href=${url}><i id=probe-b>b</i>"></iframe></div>`,
      })
      .then(({ status }) => {
        at.status = status;
      });
  });
}

const status = (page: Page) =>
  page.evaluate(() => (window as unknown as { status: string | null }).status);

test('the markup of the CSS probes is out of sight, reach and the way without its stylesheet', async ({
  harness,
  page,
}) => {
  // The stylesheet that would hide it never comes.
  await page.route('**/nunchi/cp/**', () => undefined);
  await harness.configure({ plan: { ...PLAN, probes: { cssProbeStylesheetUrl: CSS } } });
  await harness.openCollect({ autorun: '0', contexts: 'off' });
  await page.evaluate(() => {
    document.body.style.cssText = 'display:flex;justify-content:center;align-items:center;margin:0';
    document.body.innerHTML = '<form><label>Name <input id="name"></label></form>';
  });
  const layout = () =>
    page.evaluate(() => {
      const { x, y, width, height } = document.forms[0]?.getBoundingClientRect() ?? {};
      const { scrollWidth, scrollHeight } = document.documentElement;
      return { x, y, width, height, scrollWidth, scrollHeight };
    });
  const before = { layout: await layout(), picture: await page.screenshot() };
  await start(page);
  await page.waitForSelector('.probes', { state: 'attached' });
  expect(await layout()).toEqual(before.layout);
  expect(before.picture.equals(await page.screenshot())).toBe(true);
  const reached = await page.evaluate(() => {
    const at: string[] = [];
    const inside = (element: Element | null) => element?.closest('.probes, :has(> .probes)');
    for (let x = 0; x < innerWidth; x += 4) {
      for (let y = 0; y < innerHeight; y += 4) {
        const element = document.elementFromPoint(x, y);
        if (element !== document.documentElement && inside(element)) at.push(`${x},${y}`);
      }
    }
    for (const element of document.querySelectorAll<HTMLElement>('.probes *')) {
      element.focus();
      if (document.activeElement === element) at.push(element.localName);
    }
    return at;
  });
  expect(reached).toEqual([]);
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.closest('.probes'))).toBeNull();
  }
  await expect(page.getByRole('button')).toHaveCount(0);
  // All of that while it was there.
  expect(await page.locator('.probes').count()).toBe(1);
  await page.evaluate(() => (window as unknown as { stop: AbortController }).stop.abort());
  await expect(page.locator('.probes')).toHaveCount(0);
});

test('a slow link gets all of the CSS probes through', async ({ harness, page }) => {
  const order: string[] = [];
  await page.route('**/nunchi/cp/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    order.push(path.slice(path.lastIndexOf('/1/') + 2));
    await pause(600);
    if (path.endsWith('/s.css')) {
      const body = '#probe-a{background:url(h/1)}#probe-b{background:url(h/2)}';
      await route.fulfill({ contentType: 'text/css', body });
    } else {
      await route.fulfill({ contentType: 'image/gif', body: GIF });
    }
  });
  await page.route('**/nunchi/collect', (route) => {
    order.push('payload');
    return route.continue();
  });
  await harness.configure({ plan: { ...PLAN, probes: { cssProbeStylesheetUrl: CSS } } });
  await harness.openCollect({ autorun: '0', contexts: 'off' });
  // A page that has loaded much already: its Resource Timing buffer takes no more.
  await page.evaluate(() => performance.setResourceTimingBufferSize(1));
  await start(page);
  await expect.poll(() => status(page), { timeout: 15_000 }).toBe('sent');
  expect(order.at(-1)).toBe('payload');
  expect(order).toEqual(expect.arrayContaining(['/s.css', '/h/1', '/h/2']));
  const { cssProbeUrls } = await page.evaluate(
    () => (window as unknown as { probes: ProbeReport }).probes,
  );
  expect(cssProbeUrls.map((url) => url.slice(url.lastIndexOf('/1/') + 2)).sort()).toEqual([
    '/h/1',
    '/h/2',
    '/s.css',
  ]);
});

test('a stopped run sends nothing more to the STUN server', async ({
  harness,
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'needs an engine that asks a STUN server on loopback');
  const packets: number[] = [];
  const server = createSocket('udp4');
  server.on('message', () => packets.push(Date.now()));
  await new Promise<void>((resolve) => server.bind(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const iceServers = [{ urls: [`stun:127.0.0.1:${port}`] }];
    await harness.configure({ plan: { ...PLAN, probes: { iceServers } } });
    await harness.openCollect({ autorun: '0', contexts: 'off' });
    await start(page);
    // The server never answers: the browser asks again and again.
    await expect.poll(() => packets.length, { intervals: [20] }).toBeGreaterThan(0);
    await page.evaluate(() => (window as unknown as { stop: AbortController }).stop.abort());
    await pause(100);
    const sent = packets.length;
    await pause(2000);
    expect(packets.length).toBe(sent);
    expect(await status(page)).toBe('stopped');
  } finally {
    server.close();
  }
});

test('probes end before the payload is sent', async ({ harness, page }) => {
  const order: string[] = [];
  const image = { contentType: 'image/gif', body: GIF };
  await page.route('https://*.r.probe.example.com/**', async (route) => {
    await pause(700);
    await route.fulfill(image);
    order.push(`resolver ${route.request().url()}`);
  });
  await page.route('**/nunchi/cp/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/s.css')) {
      order.push('stylesheet');
      const css = '#probe-a{background:url(h/1)}#probe-b{background:url(h/2)}';
      return route.fulfill({ contentType: 'text/css', body: css });
    }
    await pause(300);
    await route.fulfill(image);
    order.push(path.slice(path.indexOf('/h/')));
  });
  await page.route('**/nunchi/collect', (route) => {
    order.push('payload');
    return route.continue();
  });
  await harness.configure({
    plan: {
      ...PLAN,
      probes: {
        // Nothing listens there: gathering ends without a server-reflexive candidate.
        iceServers: [{ urls: ['stun:127.0.0.1:34781'] }],
        resolverProbeUrl: RESOLVER,
        cssProbeStylesheetUrl: CSS,
      },
    },
  });
  await harness.openCollect({ autorun: '0', contexts: 'off' });
  const result = await page.evaluate(async () => {
    const sdk = window.__nunchiSdk;
    const options = (window as unknown as { __nunchiOptions: NunchiOptions }).__nunchiOptions;
    if (!sdk) throw new Error('SDK not loaded');
    const before = document.body.childElementCount;
    const outcome = await sdk.collect({
      ...options,
      collectors: [...sdk.collectors, ...sdk.networkCollectors],
      cssProbeMarkup: (url) =>
        `<div><i id="probe-a">a</i><iframe srcdoc="<link rel=stylesheet href=${url}><i id=probe-b>b</i>"></iframe></div>`,
    });
    const ice = outcome.report?.results.find(({ id }) => id === 'media.ice');
    return {
      status: outcome.status,
      webrtc: typeof RTCPeerConnection === 'function',
      servers: (ice?.raw as { iceServers?: unknown } | undefined)?.iceServers ?? null,
      // What the probes left in the page.
      left: document.body.childElementCount - before,
      links: document.querySelectorAll('link[rel=stylesheet]').length,
    };
  });
  expect(result.status).toBe('sent');
  expect(result.servers).toEqual(result.webrtc ? ['stun:127.0.0.1:34781'] : null);
  expect([result.left, result.links]).toEqual([0, 0]);
  expect(order.filter((step) => step === `resolver ${RESOLVER}`)).toHaveLength(1);
  // The page's hit and the frame's, which only the frame's own Resource Timing lists.
  expect(order).toEqual(expect.arrayContaining(['stylesheet', '/h/1', '/h/2']));
  expect(order.at(-1)).toBe('payload');
});
