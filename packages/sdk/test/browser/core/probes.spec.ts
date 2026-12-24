import { createSocket } from 'node:dgram';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import { TYPE_REFERENCE, TYPE_SAMPLES, typeChoice } from '../../../src/core/plan-probes.js';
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
async function start(page: Page, endpoint?: string): Promise<void> {
  await page.evaluate((endpoint) => {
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
        ...(endpoint ? { endpoint } : {}),
        collectors: [...sdk.collectors, ...sdk.networkCollectors],
        signal: at.stop.signal,
        onProbes: (report) => {
          at.probes = report;
        },
        cssProbeMarkup: (url) =>
          `<div class="probes"><i id="probe-a">aaaa</i><button>Probe</button><input type="file">` +
          Array.from({ length: 60 }, (_, bit) => `<i id="probe-${bit}">a</i>`).join('') +
          `<iframe srcdoc="<link rel=stylesheet href=${url}><i id=probe-b>b</i>"></iframe></div>`,
      })
      .then(({ status }) => {
        at.status = status;
      });
  }, endpoint);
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

test('a slow link to an API of another origin gets all of them through', async ({
  harness,
  page,
  browserName,
}) => {
  // 60 images, a font and one from the frame, a round trip each: over HTTP/1.1 the browser asks for
  // a few at a time. Nothing but the time would tell the page when they are over, if the browser
  // did not list them.
  const bits = Array.from({ length: 62 }, (_, bit) => `h/${bit}`);
  const css =
    bits
      .slice(0, 60)
      .map((url, bit) => `#probe-${bit}{background-image:url(${url})}`)
      .join('') +
    '@font-face{font-family:probe;src:url(h/60)}#probe-a{font-family:probe}' +
    '#probe-b{background-image:url(h/61)}';
  const asked: string[] = [];
  const api = createServer(async (request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://api.invalid');
    const { origin = '' } = request.headers;
    if (pathname.startsWith('/nunchi/cp/')) {
      asked.push(pathname.slice(pathname.indexOf('/1/') + 3));
      await pause(120);
      response.setHeader('access-control-allow-origin', '*');
      response.setHeader('cache-control', 'no-store');
      if (pathname.endsWith('/s.css')) response.setHeader('content-type', 'text/css').end(css);
      else response.writeHead(204).end();
      return;
    }
    response.setHeader('access-control-allow-origin', origin);
    response.setHeader('access-control-allow-credentials', 'true');
    response.setHeader('access-control-allow-headers', 'content-type, content-encoding');
    if (request.method === 'OPTIONS') {
      response.writeHead(204).end();
      return;
    }
    if (pathname.endsWith('/collect')) asked.push('payload');
    const body = pathname.endsWith('/plan')
      ? {
          ...PLAN,
          planVersion: 1,
          planId: 'p_0123456789abcdef',
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          probes: { cssProbeStylesheetUrl: CSS },
        }
      : { status: 'stored', payloadId: 'x', nonce: 'n_next' };
    response.setHeader('content-type', 'application/json').end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = api.address() as AddressInfo;
    await harness.openCollect({ autorun: '0', contexts: 'off' });
    await start(page, `http://127.0.0.1:${port}/nunchi`);
    await expect.poll(() => status(page), { timeout: 20_000 }).toBe('sent');
    const before = asked.slice(0, asked.indexOf('payload'));
    expect(new Set(before)).toEqual(new Set(['s.css', ...bits]));
    // Each load once: in Firefox, the copy of the rules that lists the images asks for none again.
    const loads = before.filter((what) => what.startsWith('h/'));
    expect(loads.filter((what, i) => loads.indexOf(what) !== i)).toEqual([]);
    expect(asked).not.toContain('cutoff');
    // The page can tell its visitor, as far as the browser lists them: WebKit at times leaves out
    // the font, although it has the answer by then.
    const { cssProbeUrls } = await page.evaluate(
      () => (window as unknown as { probes: ProbeReport }).probes,
    );
    const listed = cssProbeUrls.map((url) => url.slice(url.indexOf('/1/') + 3));
    const sure = browserName === 'webkit' ? bits.filter((bit) => bit !== 'h/60') : bits;
    expect(listed).toEqual(expect.arrayContaining(['s.css', ...sure]));
    expect(['s.css', ...bits]).toEqual(expect.arrayContaining(listed));
  } finally {
    api.close();
    api.closeAllConnections();
  }
});

test('a visitor who leaves while the probes are under way has sent what was collected', async ({
  harness,
  page,
}) => {
  // The stylesheet never comes, so the probes take all the time there is.
  await page.route('**/nunchi/cp/**', () => undefined);
  const plan = { ...PLAN, collect: ['env.navigator'], probes: { cssProbeStylesheetUrl: CSS } };
  await harness.configure({ plan });
  await harness.openCollect({ autorun: '0', contexts: 'off' });
  await start(page);
  await expect
    .poll(() =>
      page.evaluate(() => Object.keys(sessionStorage).some((key) => key.includes(':pending:'))),
    )
    .toBe(true);
  expect((await harness.captured()).collects).toEqual([]);
  await page.waitForTimeout(200); // the beacon's body is ready
  await page.goto('/harness.html');
  await expect.poll(async () => (await harness.captured()).collects.length).toBe(1);
  const [sent] = (await harness.captured()).collects;
  expect(sent).toMatchObject({ transport: 'beacon', answered: 200, payload: { attempt: 1 } });
  expect(sent?.payload.signals).toMatchObject([{ id: 'env.navigator', ok: true }]);
});

test("the page's own fonts do not hold the CSS probes up", async ({ harness, page }) => {
  await page.route('**/nunchi/cp/**', (route) =>
    route.request().url().endsWith('/s.css')
      ? route.fulfill({
          contentType: 'text/css',
          body:
            '@font-face{font-family:probe;src:url(h/2)}' +
            '#probe-a{background:url(h/1);font-family:probe}',
        })
      : route.fulfill({ contentType: 'image/gif', body: GIF }),
  );
  await page.route('**/own.woff2', () => undefined); // never answered
  const plan = { ...PLAN, collect: ['env.navigator'], probes: { cssProbeStylesheetUrl: CSS } };
  await harness.configure({ plan });
  await harness.openCollect({ autorun: '0', contexts: 'off' });
  await page.evaluate(() => {
    const add = (parent: Element, css: string) => {
      const style = document.createElement('style');
      style.textContent = css;
      parent.append(style);
    };
    add(
      document.head,
      '@font-face{font-family:Own;src:url(/own.woff2)} html,i{font-family:Own,serif}',
    );
    // One that follows the stylesheet of the probes: Chromium then builds all fonts anew.
    add(document.body, 'b{color:red}');
    document.body.append('Text');
  });
  const ownFont = () =>
    page.evaluate(() =>
      [...document.fonts].map(({ family, status }) => [family.replaceAll('"', ''), status]),
    );
  await expect.poll(ownFont).toEqual([['Own', 'loading']]);
  const took = await page.evaluate(async () => {
    const sdk = window.__nunchiSdk;
    const options = (window as unknown as { __nunchiOptions: NunchiOptions }).__nunchiOptions;
    let started = 0;
    let ended = 0;
    await sdk?.collect({
      ...options,
      cssProbeMarkup: (url) => {
        started = performance.now();
        return `<i id="probe-a">a</i><iframe srcdoc="<link rel=stylesheet href=${url}>"></iframe>`;
      },
      onProbes: () => {
        ended = performance.now();
      },
    });
    return ended - started;
  });
  // All the time that the probes have is 5 s.
  expect(took).toBeGreaterThan(0);
  expect(took).toBeLessThan(4900);
  expect(await ownFont()).toEqual([['Own', 'loading']]);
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

test('the samples of image types decode where an image of their type loads', async ({ page }) => {
  // The CSS probes count a missing image-set() load of a type the browser decodes as cut off
  // (issue #83): a sample that failed where the type is there would hide that, one that decoded
  // where it is not would mark every set.
  await page.setContent('<p>samples</p>');
  const found = await page.evaluate(async (samples) => {
    const decodes = async (type: string, base64: string) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      try {
        (await createImageBitmap(new Blob([bytes], { type }))).close();
        return true;
      } catch {
        return false;
      }
    };
    const shows = (type: string, base64: string) =>
      new Promise<boolean>((resolve) => {
        const image = new Image();
        image.onload = () => resolve(image.naturalWidth > 0);
        image.onerror = () => resolve(false);
        image.src = `data:${type};base64,${base64}`;
      });
    const out: Record<string, { decodes: boolean; shows: boolean }> = {};
    for (const [type, base64] of Object.entries(samples)) {
      out[type] = { decodes: await decodes(type, base64), shows: await shows(type, base64) };
    }
    return out;
  }, TYPE_SAMPLES);
  for (const { decodes, shows } of Object.values(found)) expect(decodes).toBe(shows);
  // Every engine that runs the tests has WebP.
  expect(found['image/webp']).toEqual({ decodes: true, shows: true });
});

test('CSS shows the sample of a type in an image-set() where the browser decodes it', async ({
  page,
  browserName,
}) => {
  // Fourth review of #94: the SDK asks CSS which types it takes (typeChoice), and decodes only
  // where CSS shows neither image. Where it shows one, it must agree with the decoder here, also
  // on a page that a zoom makes three times as large (fifth review).
  await page.setContent('<p>choices</p>');
  const choices = Object.fromEntries(
    Object.keys(TYPE_SAMPLES).map((type) => [type, typeChoice(type)]),
  );
  const found = await page.evaluate(
    async ({ samples, choices, reference }) => {
      const decodes = async (type: string, base64: string) => {
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
        try {
          (await createImageBitmap(new Blob([bytes], { type }))).close();
          return true;
        } catch {
          return false;
        }
      };
      const widthOf = async (content: string) => {
        const element = document.createElement('nunchi-type');
        element.style.setProperty('position', 'absolute');
        element.style.setProperty('display', 'inline-block');
        element.style.setProperty('content', content);
        document.body.append(element);
        let width = 0;
        for (let tries = 0; tries < 50 && width === 0; tries += 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          width = element.getBoundingClientRect().width;
        }
        element.remove();
        return width;
      };
      const out: Record<string, { decodes: boolean; widths: number[]; pngs: number[] }> = {};
      for (const [type, base64] of Object.entries(samples)) {
        out[type] = { decodes: await decodes(type, base64), widths: [], pngs: [] };
      }
      for (const zoom of ['1', '3']) {
        document.documentElement.style.setProperty('zoom', zoom);
        const png = await widthOf(reference);
        for (const type of Object.keys(samples)) {
          out[type]?.widths.push(await widthOf(String(choices[type])));
          out[type]?.pngs.push(png);
        }
      }
      return out;
    },
    { samples: TYPE_SAMPLES, choices, reference: TYPE_REFERENCE },
  );
  for (const [type, { decodes, widths, pngs }] of Object.entries(found)) {
    widths.forEach((width, at) => {
      const png = pngs[at] ?? 0;
      // The rule of typeSupport: the sample is a third or 8 thirds as wide as the PNG.
      if (width > 0 && png > 0) expect(Math.abs(width - png) > png / 3, type).toBe(decodes);
    });
  }
  // Chromium shows an image as an element's content; WebP is in every engine.
  if (browserName === 'chromium') expect(found['image/webp']?.widths[0]).toBe(1);
  console.log(browserName, JSON.stringify(found));
});
