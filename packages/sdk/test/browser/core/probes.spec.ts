import type { NunchiOptions } from '../../../src/index.js';
import { expect, test } from '../harness.js';

// The probes of a collection plan in a real page: the resolver probe's image, the CSS probes'
// stylesheet with its markup and frame, and the plan's STUN server for media.ice. They end before
// the payload goes out, whose nonce they carry (docs/specs/dedup.md, "Probe parameters").

const RESOLVER =
  'https://n-test-0001-qbz3kfm7xw2pdj4a.r.probe.example.com/r.gif?t=h5ry2nw7kd3mq6vb';
const CSS = 'cp/n_test_0001-hw5tdx2kcm4pr7nb/1/s.css';
const GIF = Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64');

test('probes end before the payload is sent', async ({ harness, page }) => {
  const order: string[] = [];
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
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
      mode: 'full',
      reason: 'new-browser',
      collect: ['env.navigator', 'media.ice'],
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
