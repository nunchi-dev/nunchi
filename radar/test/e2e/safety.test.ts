/**
 * Crawl safety and robots.txt compliance with the real crawler and Chromium, on loopback servers
 * only (review findings radar-1, radar-2, radar-4, radar-7, radar-8).
 *
 * The "web" server plays every site by Host header; `.test` names resolve to 127.0.0.1 and the
 * listed site names may reach the web server's port. The "internal" server stands for the
 * operator's own services (an admin API, a metadata endpoint): it is reachable as 127.0.0.1 and
 * as `internal.test`, and no request or connection may ever arrive there.
 */

import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { crawl } from '../../src/crawl.ts';
import type { EgressPolicy } from '../../src/egress.ts';
import type { Report } from '../../src/report.ts';
import type { Target } from '../../src/targets.ts';
import type { SiteRecord } from '../../src/visit.ts';

const SECRET = 'INTERNAL-SECRET-TOKEN-12345';
const PRIVATE_MARKER = 'LATE-PRIVATE-CONTENT';
const sandbox = process.env.RADAR_NO_SANDBOX !== '1';

let web: Server;
let internal: Server;
let webPort = 0;
let internalPort = 0;
const webHits: string[] = [];
const internalHits: string[] = [];
let internalConnections = 0;
const dirs: string[] = [];

const CANVAS_PROBE = `(() => {
  const canvas = document.createElement('canvas');
  canvas.width = 120;
  canvas.height = 40;
  const ctx = canvas.getContext('2d');
  ctx.fillText('frame probe', 4, 20);
  canvas.toDataURL();
})();`;

const html = (body: string) =>
  `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`;

/** A srcdoc frame running the canvas probe. */
const SRCDOC_PROBE = `<iframe srcdoc="${`<script>${CANVAS_PROBE}</script>`.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>`;

/** Hosts that stand for public sites: they may reach the web server's port. */
const SITE_HOSTS = new Set([
  'redirect.test',
  'redirect-norobots.test',
  'robots-redirect.test',
  'browser-hop.test',
  'turn.test',
  'framed.test',
  'widget.vendor.test',
  'wa.test',
  'api.other.test',
  'download-robots.test',
  'tarpit.test',
  'jsnav.test',
  'jsnav-local.test',
  'late.test',
  'popup.test',
  'srcdoc.test',
  'own-srcdoc.test',
  'brand.test',
  'brand-shop.test',
  'pages.test',
  'pages-filter.test',
  'pages-nofollow.test',
  'pages-leave.test',
  'elsewhere.test',
  'elsewhere-js.test',
  'pages-flip.test',
  'outside-down.test',
]);

const egress = (): EgressPolicy => ({
  resolve: async (host) => {
    if (host.endsWith('.test') || host === 'localhost') return ['127.0.0.1'];
    throw new Error(`ENOTFOUND ${host}`);
  },
  allowLocal: (host, port) => SITE_HOSTS.has(host) && port === webPort,
});

function handleWeb(req: IncomingMessage, res: ServerResponse) {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  const path = req.url ?? '/';
  webHits.push(`${host}${path}`);
  // Browser navigations ask for HTML; the crawler's own requests (robots.txt, pre-flight) do not.
  const fromBrowser = (req.headers.accept ?? '').includes('text/html');
  const local = `http://127.0.0.1:${internalPort}`;
  const send = (status: number, body: string, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
    res.end(body);
  };
  if (path === '/favicon.ico') return send(404, '');
  if (path === '/robots.txt') {
    switch (host) {
      case 'robots-redirect.test':
        return send(302, '', { location: `${local}/robots-secret` });
      case 'api.other.test':
        return send(200, 'User-agent: *\nDisallow: /\n', { 'content-type': 'text/plain' });
      case 'download-robots.test':
        return send(200, 'User-agent: *\nAllow: /\n', {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="robots.txt"',
        });
      case 'jsnav.test':
      case 'late.test':
      case 'popup.test':
      case 'pages.test':
        return send(200, 'User-agent: *\nDisallow: /private\n', { 'content-type': 'text/plain' });
      case 'pages-filter.test':
      case 'pages-nofollow.test':
      case 'pages-leave.test':
      case 'elsewhere.test':
      case 'elsewhere-js.test':
      case 'pages-flip.test':
        return send(200, 'User-agent: *\nAllow: /\n', { 'content-type': 'text/plain' });
      case 'outside-down.test':
        // Never to be asked: the page that went there is another site's.
        return send(503, '', { 'content-type': 'text/plain' });
      default:
        return send(404, '', { 'content-type': 'text/plain' });
    }
  }
  switch (`${host}${path}`) {
    case 'redirect.test/':
    case 'redirect-norobots.test/':
      return send(302, '', { location: `${local}/internal-admin?from=top-redirect` });
    case 'browser-hop.test/':
      // Only the browser is redirected, so the pre-flight does not see the local hop.
      return fromBrowser
        ? send(302, '', { location: `${local}/internal-admin?from=browser-hop` })
        : send(200, html('plain'));
    case 'turn.test/':
      return send(
        200,
        html(`<script>
          const pc = new RTCPeerConnection({ iceServers: [
            { urls: 'turn:127.0.0.1:${internalPort}?transport=tcp', username: 'u', credential: 'p' },
            { urls: 'turn:internal.test:${internalPort}?transport=tcp', username: 'u', credential: 'p' },
          ] });
          pc.createDataChannel('probe');
          pc.createOffer().then((offer) => pc.setLocalDescription(offer));
        </script>`),
      );
    case 'framed.test/':
      return send(
        200,
        html(`<iframe src="http://widget.vendor.test:${webPort}/frame.html"></iframe>`),
      );
    case 'widget.vendor.test/frame.html':
      return send(200, html(`<script>${CANVAS_PROBE}</script>`));
    case 'srcdoc.test/':
      return send(
        200,
        html(`<iframe src="http://widget.vendor.test:${webPort}/nested.html"></iframe>`),
      );
    case 'widget.vendor.test/nested.html':
      // The widget runs its code in a srcdoc child frame of its own.
      return send(200, html(SRCDOC_PROBE));
    case 'own-srcdoc.test/':
      return send(200, html(SRCDOC_PROBE));
    case 'brand.test/':
      // The target's own page fingerprints, then moves on to the brand's shop on another site.
      return send(
        200,
        html(
          `<script>${CANVAS_PROBE}\nsetTimeout(() => location.replace('http://brand-shop.test:${webPort}/'), 500);</script>`,
        ),
      );
    case 'brand-shop.test/':
      return send(200, html('shop'));
    case 'pages.test/': {
      // Links for --pages, after code that tries to change what Radar reads of them.
      const site = `http://pages.test:${webPort}`;
      const links = [
        `${site}/a`,
        `${site}/a#again`,
        `${site}/report.pdf`,
        `http://brand.test:${webPort}/`,
        `http://127.0.0.1:${internalPort}/linked`,
        `${site}/private/linked`,
        `${site}/to-local`,
        `${site}/b`,
      ];
      return send(
        200,
        html(
          `<script>Array.from = () => ['${site}/evil']; Object.defineProperty(HTMLAnchorElement.prototype, 'href', { get() { return '${site}/evil'; } });</script>${links.map((l) => `<a href="${l}">x</a>`).join('')}`,
        ),
      );
    }
    case 'pages-filter.test/': {
      // Links Radar must not follow, then pages that try to leave the site.
      const site = `http://pages-filter.test:${webPort}`;
      return send(
        200,
        html(
          [
            `<a rel="nofollow" href="${site}/nofollow">x</a>`,
            `<a rel="ugc noopener" href="${site}/ugc">x</a>`,
            `<a href="${site}/account/logout">x</a>`,
            `<a href="${site}/cart?add=1">x</a>`,
            `<a href="${site}/index.html">x</a>`,
            `<a href="${site}/out">x</a>`,
            `<a href="${site}/js-out">x</a>`,
            `<a href="${site}/ok">x</a>`,
            `<a href="${site}/later">x</a>`,
          ].join(''),
        ),
      );
    }
    case 'pages-filter.test/out':
      // A same-site link that redirects to another site.
      return send(302, '', { location: `http://elsewhere.test:${webPort}/` });
    case 'pages-filter.test/js-out':
      return send(
        200,
        html(
          `<script>${CANVAS_PROBE}\nsetTimeout(() => { location.href = 'http://elsewhere-js.test:${webPort}/'; }, 200);</script>`,
        ),
      );
    case 'pages-nofollow.test/':
      return send(
        200,
        html(
          `<meta name="robots" content="noindex, nofollow"><a href="http://pages-nofollow.test:${webPort}/a">x</a>`,
        ),
      );
    case 'pages-leave.test/':
      // The home page moves to another site by script after load; its links are not the site's.
      return send(
        200,
        html(
          `<a href="http://pages-leave.test:${webPort}/a">x</a><script>setTimeout(() => { location.href = 'http://elsewhere-js.test:${webPort}/leave'; }, 100);</script>`,
        ),
      );
    case 'pages-flip.test/': {
      // A link not to follow, then pages that leave the site in ways only the browser sees.
      const site = `http://pages-flip.test:${webPort}`;
      return send(
        200,
        html(
          [
            `<a href="${site}/users/sign_out">x</a>`,
            `<a href="${site}/account/deleteAccount">x</a>`,
            `<a href="${site}/flip">x</a>`,
            `<a href="${site}/meta">x</a>`,
            `<a href="${site}/popup">x</a>`,
            `<a href="${site}/?p=2&utm_source=nav">x</a>`,
          ].join(''),
        ),
      );
    }
    case 'pages-flip.test/flip':
      // The pre-flight sees the page; the browser is sent to another site.
      return fromBrowser
        ? send(302, '', { location: `http://outside-down.test:${webPort}/flip` })
        : send(200, html('flip'));
    case 'outside-down.test/flip':
      return send(200, html(`<script>${CANVAS_PROBE}</script>`));
    case 'pages-flip.test/meta':
      return send(
        200,
        html(
          `<meta http-equiv="refresh" content="0; url=http://elsewhere-js.test:${webPort}/meta">`,
        ),
      );
    case 'pages-flip.test/popup':
      return send(
        200,
        html(`<script>window.open('http://elsewhere-js.test:${webPort}/popup');</script>`),
      );
    case 'pages-flip.test/?p=2&utm_source=nav':
      return send(200, html('second page'));
    case 'pages.test/to-local':
      return send(302, '', { location: `${local}/internal-admin?from=linked-page` });
    case 'wa.test/':
      return send(302, '', { location: `http://api.other.test:${webPort}/` });
    case 'tarpit.test/':
      // Anti-automation tarpit: the crawler's scroll never returns.
      return send(200, html('<script>window.scrollTo = function () { for (;;) {} };</script>'));
    case 'jsnav.test/':
      return send(
        200,
        html(`<script>setTimeout(() => { location.href = '/private/page'; }, 100);</script>`),
      );
    case 'jsnav-local.test/':
      return send(
        200,
        html(
          `<script>setTimeout(() => { location.href = 'http://internal.test:${internalPort}/admin'; }, 100);</script>`,
        ),
      );
    case 'late.test/':
      return fromBrowser
        ? send(302, '', { location: '/private/landing' })
        : send(200, html('plain'));
    case 'late.test/private/landing':
      return send(200, html(`${PRIVATE_MARKER}<script>${CANVAS_PROBE}</script>`));
    case 'popup.test/':
      return send(200, html(`<script>window.open('/private/popup');</script>`));
    default:
      return send(200, html(`page ${host}<script>${CANVAS_PROBE}</script>`));
  }
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

beforeAll(async () => {
  web = createServer(handleWeb);
  internal = createServer((req, res) => {
    internalHits.push(req.url ?? '');
    res.end(SECRET);
  });
  internal.on('connection', () => {
    internalConnections += 1;
  });
  webPort = await listen(web);
  internalPort = await listen(internal);
});

afterAll(async () => {
  for (const server of [web, internal]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function runCrawl(targets: Target[], respectRobots: boolean, pages = 1) {
  const outDir = await mkdtemp(join(tmpdir(), 'radar-safety-'));
  if (process.env.RADAR_KEEP_RUNS !== '1') dirs.push(outDir);
  const blocklist = join(outDir, 'list.txt');
  await writeFile(blocklist, '||vendor.test^\n');
  const { report } = await crawl({
    targets,
    outDir: join(outDir, 'run'),
    concurrency: 4,
    timeoutMs: 8000,
    settleMs: 1500,
    deadlineMarginMs: 2000,
    allowRemote: false,
    respectRobots,
    headless: true,
    pages,
    linkPauseMs: 0,
    sandbox,
    vendors: [{ id: 'widget', name: 'Widget Vendor', hosts: ['vendor.test'], source: 'test' }],
    blocklistFiles: [blocklist],
    list: { id: 'safety' },
    egress: egress(),
  });
  const runDir = join(outDir, 'run');
  const site = async (rank: number) => {
    const key = (await readdir(join(runDir, 'sites'))).find(
      (k) => Number(k.split('-')[0]) === rank,
    );
    if (!key) throw new Error(`no record for rank ${rank}`);
    return {
      dir: join(runDir, 'sites', key),
      record: JSON.parse(
        await readFile(join(runDir, 'sites', key, 'site.json'), 'utf8'),
      ) as SiteRecord,
    };
  };
  return { report, runDir, site };
}

async function blobsContaining(runDir: string, marker: string): Promise<number> {
  let found = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if ((await readFile(path, 'latin1')).includes(marker)) found += 1;
    }
  };
  await walk(join(runDir, 'blobs'));
  return found;
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

const t = (rank: number, host: string, path = '/'): Target => ({
  rank,
  domain: host,
  url: `http://${host}:${webPort}${path}`,
});

describe('crawl safety with robots.txt', () => {
  let result: Awaited<ReturnType<typeof runCrawl>>;
  let report: Report;

  beforeAll(async () => {
    result = await runCrawl(
      [
        t(1, 'redirect.test'),
        t(2, 'robots-redirect.test'),
        t(3, 'browser-hop.test'),
        t(4, 'turn.test'),
        t(5, 'framed.test'),
        t(6, 'wa.test'),
        t(7, 'download-robots.test'),
        t(8, 'tarpit.test'),
        { rank: 9, domain: '127.0.0.1', url: `http://127.0.0.1:${webPort}/` },
        { rank: 10, domain: 'localhost', url: `http://localhost:${webPort}/` },
        t(11, 'jsnav.test'),
        t(12, 'late.test'),
        t(13, 'popup.test'),
        t(14, 'srcdoc.test'),
        t(15, 'own-srcdoc.test'),
        t(16, 'brand.test'),
      ],
      true,
    );
    report = result.report;
  }, 300_000);

  it('never reaches a local service, whatever the path (radar-1)', async () => {
    expect(internalHits).toEqual([]);
    expect(internalConnections).toBe(0);
    expect(await blobsContaining(result.runDir, SECRET)).toBe(0);
  });

  it('refuses a redirect to a local address before requesting it', async () => {
    const { record } = await result.site(1);
    expect(record.status).toBe('blocked-by-policy');
    expect(record.robots).toMatchObject({ allowed: false, reason: 'blocked' });
  });

  it('refuses a robots.txt that redirects to a local address', async () => {
    const { record } = await result.site(2);
    expect(record).toMatchObject({
      status: 'blocked-by-policy',
      robots: { allowed: false, reason: 'blocked' },
    });
  });

  it('refuses a local redirect hop that only the browser sees', async () => {
    const { record } = await result.site(3);
    expect(record.status).toBe('blocked-by-policy');
    expect(record.blockedRequests).toContainEqual(
      expect.objectContaining({
        url: `http://127.0.0.1:${internalPort}/internal-admin?from=browser-hop`,
        target: 'loopback',
        via: 'proxy',
      }),
    );
  });

  it('refuses WebRTC TURN over TCP to local addresses', async () => {
    const { record } = await result.site(4);
    expect(record.status).toBe('ok');
    expect(record.blockedRequests.filter((b) => b.kind === 'connect').length).toBeGreaterThan(0);
  });

  it('reports inline code of a third-party frame as served by that frame (radar-2)', () => {
    const framed = report.sites.find((s) => s.rank === 5);
    expect(framed?.techniques).toContain('canvas');
    expect(framed?.firstPartyFingerprinting).toBe(false);
    const script = framed?.findings.find((f) => f.technique === 'canvas')?.scripts[0];
    expect(script).toMatchObject({
      url: `http://widget.vendor.test:${webPort}/frame.html`,
      serving: 'third-party-frame',
      vendor: { id: 'widget', matchedBy: 'host' },
      blocklist: { servedUrlListed: true, rule: '||vendor.test^' },
    });
  });

  it('attributes a srcdoc frame to the frame that contains it (radar-2)', async () => {
    const canvasScripts = (rank: number) =>
      report.sites.find((s) => s.rank === rank)?.findings.find((f) => f.technique === 'canvas')
        ?.scripts ?? [];
    const nested = `http://widget.vendor.test:${webPort}/nested.html`;
    const { record } = await result.site(14);
    // The widget's srcdoc child as Radar saw it, and the document that reported from it.
    const frames = record.frames ?? [];
    const srcdoc = frames.findIndex(
      (f) => f.container === nested && f.top === `http://srcdoc.test:${webPort}/`,
    );
    expect(frames[srcdoc]?.urls).toEqual([expect.stringMatching(/^about:(srcdoc|blank)$/)]);
    expect(record.documentFrames).toContainEqual(
      expect.objectContaining({ frame: srcdoc, url: 'about:srcdoc' }),
    );
    expect(record.frameParents).toBeUndefined();
    expect(canvasScripts(14)).toEqual([
      expect.objectContaining({
        url: 'about:srcdoc',
        serving: 'third-party-frame',
        documentUrl: nested,
        vendor: { id: 'widget', name: 'Widget Vendor', matchedBy: 'host' },
        blocklist: expect.objectContaining({ servedUrlListed: true, rule: '||vendor.test^' }),
      }),
    ]);
    expect(report.sites.find((s) => s.rank === 14)?.firstPartyFingerprinting).toBe(false);
    // The page's own srcdoc frame is the page's.
    expect(canvasScripts(15)).toEqual([
      expect.objectContaining({ url: 'about:srcdoc', serving: 'inline' }),
    ]);
    expect(report.sites.find((s) => s.rank === 15)?.firstPartyFingerprinting).toBe(true);
  });

  it("keeps a page's inline code its own after it navigated to another site (radar-r2-5)", async () => {
    const { record } = await result.site(16);
    expect(record).toMatchObject({ status: 'ok', finalUrl: `http://brand-shop.test:${webPort}/` });
    const site = report.sites.find((s) => s.rank === 16);
    expect(site?.findings.find((f) => f.technique === 'canvas')?.scripts).toEqual([
      expect.objectContaining({ url: `http://brand.test:${webPort}/`, serving: 'inline' }),
    ]);
    expect(site?.firstPartyFingerprinting).toBe(true);
  });

  it('does not load a redirect target whose robots.txt disallows it (radar-4)', async () => {
    const { record } = await result.site(6);
    expect(record).toMatchObject({
      status: 'skipped-robots',
      robots: { allowed: false, reason: 'rules', url: `http://api.other.test:${webPort}/` },
    });
    expect(webHits).not.toContain('api.other.test/');
  });

  it('reads a robots.txt served as a download (radar-4)', async () => {
    const { record } = await result.site(7);
    expect(record).toMatchObject({ status: 'ok', robots: { allowed: true, reason: 'rules' } });
  });

  it('ends a visit stuck in page script at its deadline and finishes the run (radar-8)', async () => {
    const { record } = await result.site(8);
    expect(record).toMatchObject({ status: 'timeout', error: 'the visit exceeded its deadline' });
    // Deadline: 8000 + 1500 + 600 + 2000 ms, plus closing the context.
    expect(record.durationMs).toBeLessThan(12_100 + 15_000);
    expect(report.summary.sites).toBe(16);
    expect(report.run.finishedAt).toBeDefined();
  });

  it('crawls local targets addressed by IP and localhost in local mode (radar-7)', async () => {
    for (const rank of [9, 10]) {
      const { record } = await result.site(rank);
      expect(record, `rank ${rank}`).toMatchObject({
        status: 'ok',
        httpStatus: 200,
        robots: { allowed: true, reason: 'missing' },
        blockedRequests: [],
        droppedEvents: 0,
      });
      expect(record.events).toBeGreaterThan(0);
    }
  });

  it('does not follow a script navigation or a popup to a disallowed page (radar-4)', async () => {
    const { record } = await result.site(11);
    expect(record.status).toBe('ok');
    expect(record.refusedNavigations).toEqual([`http://jsnav.test:${webPort}/private/page`]);
    expect(record.finalUrl).toBe(`http://jsnav.test:${webPort}/`);
    const popup = await result.site(13);
    expect(popup.record.refusedNavigations).toEqual([`http://popup.test:${webPort}/private/popup`]);
    expect(webHits).not.toContain('jsnav.test/private/page');
    expect(webHits).not.toContain('popup.test/private/popup');
  });

  it('discards the evidence of a visit that reached a disallowed page (radar-4)', async () => {
    const { record, dir } = await result.site(12);
    expect(record).toMatchObject({
      status: 'skipped-robots',
      discarded: true,
      robots: { allowed: false, url: `http://late.test:${webPort}/private/landing` },
    });
    for (const file of ['events.jsonl', 'scripts.json', 'network.har']) {
      expect(await exists(join(dir, file)), file).toBe(false);
    }
    // Nor what its frames held.
    expect(record.frames).toBeUndefined();
    expect(record.documentFrames).toBeUndefined();
    expect(await blobsContaining(result.runDir, PRIVATE_MARKER)).toBe(0);
  });
});

describe('crawl safety without robots.txt', () => {
  let result: Awaited<ReturnType<typeof runCrawl>>;

  beforeAll(async () => {
    result = await runCrawl([t(1, 'redirect-norobots.test'), t(2, 'jsnav-local.test')], false);
  }, 180_000);

  it('refuses the local redirect in the pre-flight', async () => {
    const { record } = await result.site(1);
    expect(record).toMatchObject({ status: 'blocked-by-policy', robots: { reason: 'ignored' } });
    expect(record.blockedRequests).toContainEqual(
      expect.objectContaining({ target: 'loopback', via: 'preflight' }),
    );
  });

  it('refuses a script navigation to a name that resolves to a local address', async () => {
    const { record } = await result.site(2);
    expect(record.blockedRequests).toContainEqual(
      expect.objectContaining({
        url: `http://internal.test:${internalPort}/admin`,
        target: 'loopback',
        via: 'proxy',
      }),
    );
    expect(internalHits).toEqual([]);
    expect(internalConnections).toBe(0);
  });
});

describe('crawl of the pages a home page links to (--pages)', () => {
  let result: Awaited<ReturnType<typeof runCrawl>>;

  beforeAll(async () => {
    result = await runCrawl([t(1, 'pages.test')], true, 4);
  }, 180_000);

  it('visits the first same-site page links, each with its own checks', async () => {
    const site = `http://pages.test:${webPort}`;
    const { record } = await result.site(1);
    // The page's own code could not change what Radar read of its links.
    expect(record.links).toEqual([`${site}/a`, `${site}/private/linked`, `${site}/to-local`]);
    const linked = async (page: number) =>
      JSON.parse(
        await readFile(
          join(result.runDir, 'sites', `0000001-pages.test-p${page}`, 'site.json'),
          'utf8',
        ),
      ) as SiteRecord;
    expect(await linked(2)).toMatchObject({ page: 2, url: `${site}/a`, status: 'ok' });
    expect((await linked(2)).links).toBeUndefined();
    expect(await linked(3)).toMatchObject({ page: 3, status: 'skipped-robots' });
    // Its redirect to a local address is another site's page too: never requested.
    expect(await linked(4)).toMatchObject({ page: 4, status: 'left-site' });
    expect(webHits).not.toContain('pages.test/private/linked');
    expect(webHits).not.toContain('pages.test/b');
    expect(webHits).not.toContain('pages.test/evil');
    expect(webHits).not.toContain('pages.test/report.pdf');
    expect(internalHits).toEqual([]);
    expect(internalConnections).toBe(0);
  });

  it('counts the site once and reports each linked page', () => {
    const report = result.report;
    expect(report.sites.map((s) => [s.page, s.status])).toEqual([
      [undefined, 'ok'],
      [2, 'ok'],
      [3, 'skipped-robots'],
      [4, 'left-site'],
    ]);
    expect(report.sites[1]?.techniques).toEqual(['canvas']);
    expect(report.summary).toMatchObject({
      sites: 1,
      statuses: { ok: 1 },
      linkedPages: { visits: 3, completed: 1 },
      sitesWithFingerprinting: 1,
    });
  });
});

describe('links Radar does not follow, and linked pages that leave the site (--pages)', () => {
  let result: Awaited<ReturnType<typeof runCrawl>>;

  beforeAll(async () => {
    result = await runCrawl(
      [t(1, 'pages-filter.test'), t(2, 'pages-nofollow.test'), t(3, 'pages-leave.test')],
      true,
      4,
    );
  }, 180_000);

  const linked = async (key: string) =>
    JSON.parse(
      await readFile(join(result.runDir, 'sites', key, 'site.json'), 'utf8'),
    ) as SiteRecord;

  it('skips nofollow, account and cart links and the home page itself', async () => {
    const site = `http://pages-filter.test:${webPort}`;
    expect((await result.site(1)).record.links).toEqual([
      `${site}/out`,
      `${site}/js-out`,
      `${site}/ok`,
    ]);
    for (const path of ['nofollow', 'ugc', 'account/logout', 'cart?add=1', 'later']) {
      expect(webHits).not.toContain(`pages-filter.test/${path}`);
    }
    expect((await result.site(2)).record.links).toEqual([]);
    expect(webHits).not.toContain('pages-nofollow.test/a');
  });

  it('discards a linked page that redirects to another site, unrequested', async () => {
    expect(await linked('0000001-pages-filter.test-p2')).toMatchObject({
      page: 2,
      status: 'left-site',
      events: 0,
    });
    expect(webHits).not.toContain('elsewhere.test/');
    expect(webHits).not.toContain('elsewhere.test/robots.txt');
  });

  it('stops a linked page that navigates to another site by script', async () => {
    const record = await linked('0000001-pages-filter.test-p3');
    expect(record).toMatchObject({ page: 3, status: 'ok' });
    expect(record.offSiteNavigations).toEqual([`http://elsewhere-js.test:${webPort}/`]);
    expect(webHits).not.toContain('elsewhere-js.test/');
    expect(await linked('0000001-pages-filter.test-p4')).toMatchObject({ page: 4, status: 'ok' });
  });

  it('takes no links from a home page that moved to another site', async () => {
    expect((await result.site(3)).record.links).toEqual([]);
    expect(webHits).not.toContain('pages-leave.test/a');
  });

  it('reports the page that left, and counts only the pages of the site', () => {
    const report = result.report;
    const filter = report.sites.filter((s) => s.domain === 'pages-filter.test');
    expect(filter.map((s) => [s.page, s.status])).toEqual([
      [undefined, 'ok'],
      [2, 'left-site'],
      [3, 'ok'],
      [4, 'ok'],
    ]);
    expect(report.summary.linkedPages).toEqual({ visits: 3, completed: 2 });
  });
});

describe('linked pages that leave the site only in the browser (--pages)', () => {
  let result: Awaited<ReturnType<typeof runCrawl>>;

  beforeAll(async () => {
    result = await runCrawl([t(1, 'pages-flip.test')], true, 5);
  }, 180_000);

  const linked = async (page: number) =>
    JSON.parse(
      await readFile(
        join(result.runDir, 'sites', `0000001-pages-flip.test-p${page}`, 'site.json'),
        'utf8',
      ),
    ) as SiteRecord;

  it("skips account links written with an underscore or run together, and keeps the root's query", async () => {
    const site = `http://pages-flip.test:${webPort}`;
    expect((await result.site(1)).record.links).toEqual([
      `${site}/flip`,
      `${site}/meta`,
      `${site}/popup`,
      `${site}/?p=2&utm_source=nav`,
    ]);
    expect(webHits).not.toContain('pages-flip.test/users/sign_out');
    expect(webHits).not.toContain('pages-flip.test/account/deleteAccount');
    expect(await linked(5)).toMatchObject({ page: 5, status: 'ok' });
  });

  it("discards a page redirected to another site in the browser, without that site's robots.txt", async () => {
    expect(await linked(2)).toMatchObject({
      page: 2,
      status: 'left-site',
      discarded: true,
      events: 0,
    });
    expect(webHits).not.toContain('outside-down.test/robots.txt');
  });

  it('stops a meta refresh and a popup to another site', async () => {
    expect((await linked(3)).offSiteNavigations).toEqual([
      `http://elsewhere-js.test:${webPort}/meta`,
    ]);
    expect((await linked(4)).offSiteNavigations).toEqual([
      `http://elsewhere-js.test:${webPort}/popup`,
    ]);
    expect(webHits).not.toContain('elsewhere-js.test/meta');
    expect(webHits).not.toContain('elsewhere-js.test/popup');
  });
});
