/**
 * Where inline code belongs, with the real crawler and Chromium on loopback servers only (review
 * findings radar-2, radar-r3-1, radar-r3-3). The targets are the reviewer's round-3 variants: code
 * a third party ran in frames, popups and documents it made, pages a visit passed through or
 * moved on to, and batches a frame forged. None of them may be counted as the site's own; the
 * controls at the end are.
 */

import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type CrawlOptions, crawl } from '../../src/crawl.ts';
import type { EgressPolicy } from '../../src/egress.ts';
import type { Report, ReportScript } from '../../src/report.ts';
import { FIRST_PARTY_SERVINGS } from '../../src/serving.ts';
import type { Target } from '../../src/targets.ts';
import type { SiteRecord } from '../../src/visit.ts';

const sandbox = process.env.RADAR_NO_SANDBOX !== '1';
let web: Server;
let webPort = 0;
const dirs: string[] = [];

const CANVAS_PROBE = `(() => {
  const canvas = document.createElement('canvas');
  canvas.width = 120;
  canvas.height = 40;
  const ctx = canvas.getContext('2d');
  ctx.fillText('frame probe', 4, 20);
  canvas.toDataURL();
})();`;

/** Measures text in this many font families, in each so many times. */
const fontProbe = (families: number, times = 1) => `(() => {
  const ctx = document.createElement('canvas').getContext('2d');
  for (let i = 0; i < ${families}; i++) {
    ctx.font = '12px "Family ' + i + '"';
    for (let n = 0; n < ${times}; n++) ctx.measureText('mmmm');
  }
})();`;

const html = (body: string) =>
  `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`;
const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
const PROBE_DOC = `<script>${CANVAS_PROBE}</script>`;
const PROBE_DOC_JS = JSON.stringify(PROBE_DOC).replace(/<\/script>/g, '<\\/script>');
const PROBE_DATA = `data:text/html;base64,${Buffer.from(html(PROBE_DOC)).toString('base64')}`;
/** A document id of the form the observer makes (16 hex digits). */
const FORGED_ID = 'f0f0f0f0f0f0f0f0';

const SITES = [
  'v1.test',
  'v2.test',
  'v3.test',
  'v4.test',
  'hop.test',
  'v6.test',
  'v7.test',
  'v8.test',
  'v9.test',
  'v10.test',
  'v11.test',
  'v12.test',
  'v13.test',
  'v14.test',
  'v15.test',
  'v16.test',
  'own.test',
  'srcdoc-own.test',
  'srcdoc-two.test',
  '3ds.test',
  'helper.test',
  'nest-data.test',
  'nest-blank.test',
  'nest-forged.test',
  'tojson.test',
  'hide-blank.test',
  'hide-data.test',
  'credpop.test',
  'mix-fonts.test',
  'mix-canvas.test',
  'mix-vendor.test',
  'hide-lazy.test',
  'hide-srcdoc.test',
  'hide-datachild.test',
  'two-fonts.test',
  'call.test',
  'busy-fonts.test',
  'repeat-first.test',
  'repeat-last.test',
];
const SITE_HOSTS = new Set([
  ...SITES,
  'isolated.test',
  'widget.vendor.test',
  'bounce.vendor.test',
  'login.vendor.test',
  'captcha.vendor.test',
  'frames.adnet.test',
  'static.own.test',
  'acs.vendor.test',
]);

const egress = (): EgressPolicy => ({
  resolve: async (host) => {
    if (host.endsWith('.test')) return ['127.0.0.1'];
    throw new Error(`ENOTFOUND ${host}`);
  },
  allowLocal: (host, port) => SITE_HOSTS.has(host) && port === webPort,
});

/** A batch for the observer's binding with this document id, claiming `url` for it and its code. */
const forgedBatch = (id: string, url: string) =>
  JSON.stringify({
    v: 1,
    doc: { id, url, top: false },
    events: [
      {
        seq: 1,
        t: 1,
        kind: 'canvas.readback',
        api: 'HTMLCanvasElement.toDataURL',
        data: {
          canvas: 1,
          width: 120,
          height: 40,
          method: 'toDataURL',
          text: true,
          connected: false,
        },
        script: { url, line: 1, col: 1 },
      },
    ],
  });

function handleWeb(req: IncomingMessage, res: ServerResponse) {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  const path = (req.url ?? '/').replace(/\?.*$/, '');
  const send = (status: number, body: string, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
    res.end(body);
  };
  const widget = (p: string) => `http://widget.vendor.test:${webPort}/${p}`;
  const frame = (p: string) => html(`<iframe src="${widget(p)}"></iframe>`);
  const pixelSrcdoc = `<iframe srcdoc="${attr(`<script>fetch('http://frames.adnet.test:${webPort}/pixel.gif').catch(() => {});</script>`)}"></iframe>`;
  if (path === '/favicon.ico') return send(404, '');
  if (path === '/robots.txt') return send(404, '', { 'content-type': 'text/plain' });
  switch (`${host}${path}`) {
    // v1: inline code of a widget frame.
    case 'v1.test/':
      return send(200, frame('frame.html'));
    case 'widget.vendor.test/frame.html':
    case 'bounce.vendor.test/frame.html':
    case 'login.vendor.test/frame.html':
      return send(200, html(PROBE_DOC));
    // radar-r11-1: the same, and the code writes into its document.
    case 'isolated.test/':
      return send(200, frame('writes.html'));
    case 'widget.vendor.test/writes.html':
      return send(
        200,
        html(`<iframe id="c"></iframe><script>
          const d = document.getElementById('c').contentDocument;
          d.open(); d.write(${JSON.stringify(`<script>${CANVAS_PROBE} document.write('<p>ad</p>');</script>`).replace(/<\/script>/g, '<\\/script>')}); d.close();
        </script>`),
      );
    // v2: the widget writes its code into an about:blank child.
    case 'v2.test/':
      return send(200, frame('blankchild.html'));
    case 'widget.vendor.test/blankchild.html':
      return send(
        200,
        html(`<iframe id="c"></iframe><script>
          const d = document.getElementById('c').contentDocument;
          d.open(); d.write(${PROBE_DOC_JS}); d.close();
        </script>`),
      );
    // v3 (path a): the widget frame navigates itself to a data: document.
    case 'v3.test/':
      return send(200, frame('selfdata.html'));
    case 'widget.vendor.test/selfdata.html':
      return send(200, html(`<script>location.replace('${PROBE_DATA}');</script>`));
    // v4: the widget runs its code in a blob: child.
    case 'v4.test/':
      return send(200, frame('blobchild.html'));
    case 'widget.vendor.test/blobchild.html':
      return send(
        200,
        html(`<script>
          const f = document.createElement('iframe');
          f.src = URL.createObjectURL(new Blob([${PROBE_DOC_JS}], { type: 'text/html' }));
          document.body.append(f);
        </script>`),
      );
    // hop (path b): the target bounces through another site, which it also embeds as a frame.
    case 'hop.test/':
      return send(302, '', { location: `http://bounce.vendor.test:${webPort}/b` });
    case 'bounce.vendor.test/b':
      return send(302, '', { location: `http://hop.test:${webPort}/home` });
    case 'hop.test/home':
      return send(
        200,
        html(`<iframe src="http://bounce.vendor.test:${webPort}/frame.html"></iframe>`),
      );
    // v6: a javascript: URL child of the widget.
    case 'v6.test/':
      return send(200, frame('jsurl.html'));
    case 'widget.vendor.test/jsurl.html':
      return send(
        200,
        html(`<script>
          const f = document.createElement('iframe');
          f.src = 'javascript:' + JSON.stringify(${PROBE_DOC_JS});
          document.body.append(f);
        </script>`),
      );
    // v7: the widget's srcdoc child fingerprints, then the widget frame is replaced by a page of
    // the embedding site before the observer's flush.
    case 'v7.test/':
      return send(200, frame('race.html'));
    case 'widget.vendor.test/race.html':
      return send(
        200,
        html(
          `<script>onmessage = () => location.replace('http://v7.test:${webPort}/passback.html');</script><iframe srcdoc="${attr(`<script>${CANVAS_PROBE}\nparent.postMessage('done', '*');</script>`)}"></iframe>`,
        ),
      );
    case 'v7.test/passback.html':
      return send(200, html('passback'));
    // v8: the widget writes its code into a popup.
    case 'v8.test/':
      return send(200, frame('popup.html'));
    case 'widget.vendor.test/popup.html':
      return send(
        200,
        html(`<script>
          const w = window.open('about:blank');
          if (w) { w.document.write(${PROBE_DOC_JS}); w.document.close(); }
        </script>`),
      );
    // v9: a third-party script in the page writes its code into an about:blank frame.
    case 'v9.test/':
      return send(200, html(`<script src="${widget('loader.js')}"></script>`));
    case 'widget.vendor.test/loader.js':
      return send(
        200,
        `(() => { const f = document.createElement('iframe'); document.body.append(f);
          const d = f.contentDocument; d.open(); d.write(${PROBE_DOC_JS}); d.close(); })();`,
        { 'content-type': 'text/javascript' },
      );
    // v10: a data: child of the widget.
    case 'v10.test/':
      return send(200, frame('datachild.html'));
    case 'widget.vendor.test/datachild.html':
      return send(200, html(`<iframe src="${PROBE_DATA}"></iframe>`));
    // v11 (path a): the widget frame navigates itself to a data: document by meta refresh.
    case 'v11.test/':
      return send(200, frame('metadata.html'));
    case 'widget.vendor.test/metadata.html':
      return send(
        200,
        `<!doctype html><html><head><meta http-equiv="refresh" content="0;url=${PROBE_DATA}"></head><body></body></html>`,
      );
    // v12: the widget's srcdoc child navigates itself to data:.
    case 'v12.test/':
      return send(200, frame('nesteddata.html'));
    case 'widget.vendor.test/nesteddata.html':
      return send(
        200,
        html(
          `<iframe srcdoc="${attr(`<script>location.replace('${PROBE_DATA}');</script>`)}"></iframe>`,
        ),
      );
    // v13: one widget frame empties its sibling widget frame and injects code into it.
    case 'v13.test/':
      return send(
        200,
        html(
          `<iframe src="${widget('plain.html')}"></iframe><iframe src="${widget('sibling.html')}"></iframe>`,
        ),
      );
    case 'widget.vendor.test/plain.html':
      return send(200, html('plain'));
    case 'widget.vendor.test/sibling.html':
      return send(
        200,
        html(`<script>
          setTimeout(() => {
            parent[0].location = 'about:blank';
            setTimeout(() => {
              const d = parent[0].document;
              const s = d.createElement('script');
              s.textContent = ${JSON.stringify(CANVAS_PROBE)};
              d.body.appendChild(s);
            }, 300);
          }, 200);
        </script>`),
      );
    // v14 (path d): the widget frame reports a batch that claims the embedding page's URL.
    case 'v14.test/':
      return send(200, frame('forge.html'));
    case 'widget.vendor.test/forge.html':
      return send(
        200,
        html(
          `<script>window.__nunchiRadarEmit(${JSON.stringify(forgedBatch(FORGED_ID, `http://v14.test:${webPort}/`))});</script>`,
        ),
      );
    // v16 (radar-r3-1): the widget frame reports batches under ids that are object keys.
    case 'v16.test/':
      return send(200, frame('keys.html'));
    case 'widget.vendor.test/keys.html':
      return send(
        200,
        html(
          `<script>for (const id of ['constructor', '__proto__', 'hasOwnProperty']) window.__nunchiRadarEmit(${JSON.stringify(forgedBatch('ID', `http://v16.test:${webPort}/`))}.replace('"ID"', JSON.stringify(id)));</script>`,
        ),
      );
    // v15 (path c): the page embeds a login vendor's frame, then moves on to that vendor's page.
    case 'v15.test/':
      return send(
        200,
        html(
          `<iframe src="http://login.vendor.test:${webPort}/frame.html"></iframe><script>setTimeout(() => location.replace('http://login.vendor.test:${webPort}/signin'), 700);</script>`,
        ),
      );
    // Controls: the site's own same-site frame, data: frame and about:blank frame it wrote.
    case 'own.test/':
      return send(
        200,
        html(
          `<iframe src="http://static.own.test:${webPort}/frame.html"></iframe><iframe src="${PROBE_DATA}"></iframe><iframe id="b"></iframe><script>
            const d = document.getElementById('b').contentDocument;
            d.open(); d.write(${PROBE_DOC_JS}); d.close();
          </script>`,
        ),
      );
    case 'static.own.test/frame.html':
      return send(200, html(PROBE_DOC));
    // radar-r3-3: the page's own srcdoc frame fingerprints; an ad frame's srcdoc child only
    // fetches a pixel.
    case 'srcdoc-own.test/':
      return send(
        200,
        html(
          `<iframe src="http://frames.adnet.test:${webPort}/slot.html"></iframe><iframe srcdoc="${attr(PROBE_DOC)}"></iframe>`,
        ),
      );
    case 'frames.adnet.test/slot.html':
      return send(200, html(pixelSrcdoc));
    // radar-r3-3: a captcha frame's srcdoc child fingerprints beside the ad frame's.
    case 'srcdoc-two.test/':
      return send(
        200,
        html(
          `<iframe src="http://frames.adnet.test:${webPort}/slot.html"></iframe><iframe src="http://captcha.vendor.test:${webPort}/c.html"></iframe>`,
        ),
      );
    case 'captcha.vendor.test/c.html':
      return send(200, html(`<iframe srcdoc="${attr(PROBE_DOC)}"></iframe>`));
    // radar-r4-1: a 3-D Secure widget runs its code in its child frame's initial document, then
    // sends the child to the site's return page, which runs the site's code.
    case '3ds.test/':
      return send(
        200,
        html(`<iframe src="http://acs.vendor.test:${webPort}/challenge.html"></iframe>`),
      );
    case 'acs.vendor.test/challenge.html':
      return send(
        200,
        html(`<iframe id="c"></iframe><script>
          const c = document.getElementById('c');
          const d = c.contentDocument; d.open(); d.write(${PROBE_DOC_JS}); d.close();
          setTimeout(() => { c.src = 'http://3ds.test:${webPort}/return.html'; }, 400);
        </script>`),
      );
    case '3ds.test/return.html':
      return send(200, html(PROBE_DOC));
    // radar-r4-1, reverse: the site runs its own code in a helper frame's initial document, and
    // an ad loads into that frame afterwards.
    case 'helper.test/':
      return send(
        200,
        html(`<script>
          const f = document.createElement('iframe'); document.body.append(f);
          const d = f.contentDocument; d.open(); d.write(${PROBE_DOC_JS}); d.close();
          setTimeout(() => { f.src = 'http://frames.adnet.test:${webPort}/creative.html'; }, 400);
        </script>`),
      );
    // radar-r5-3: Prototype.js 1.6 defines this; Playwright's own binding function fails on it.
    // radar-r6-3: the page sends the empty child of a widget's frame to a document of its own.
    case 'hide-blank.test/':
      return send(
        200,
        html(`<iframe src="${widget('emptychild.html')}"></iframe><script>
          setTimeout(() => {
            frames[0].frames[0].location = 'about:blank';
            setTimeout(() => {
              const d = frames[0].frames[0].document;
              const s = d.createElement('script');
              s.textContent = ${JSON.stringify(CANVAS_PROBE)};
              d.body.append(s);
            }, 400);
          }, 600);
        </script>`),
      );
    case 'hide-data.test/':
      return send(
        200,
        html(`<iframe src="${widget('emptychild.html')}"></iframe><script>
          setTimeout(() => { frames[0].frames[0].location = '${PROBE_DATA}'; }, 600);
        </script>`),
      );
    // radar-r7-1: children whose own document the page gets ahead of, none of which requests a page
    // before it commits something.
    case 'hide-lazy.test/':
    case 'hide-srcdoc.test/':
    case 'hide-datachild.test/': {
      const kind = host.replace('.test', '.html');
      return send(
        200,
        html(`<iframe src="${widget(kind)}"></iframe><script>
          const timer = setInterval(() => {
            if (frames[0].length === 0) return;
            clearInterval(timer);
            frames[0].frames[0].location = 'about:blank';
            setTimeout(() => {
              const d = frames[0].frames[0].document;
              const s = d.createElement('script');
              s.textContent = ${JSON.stringify(CANVAS_PROBE)};
              d.body.append(s);
            }, 500);
          }, 1);
        </script>`),
      );
    }
    case 'widget.vendor.test/hide-lazy.html':
      return send(
        200,
        html(`<div style="height:9000px"></div><iframe loading="lazy" src="plain.html"></iframe>`),
      );
    case 'widget.vendor.test/hide-srcdoc.html':
      return send(200, html('<iframe srcdoc="plain"></iframe>'));
    case 'widget.vendor.test/hide-datachild.html':
      return send(200, html('<iframe src="data:text/html,plain"></iframe>'));
    // radar-r7-2: two services measure the same fonts, the second some more.
    case 'two-fonts.test/':
      return send(
        200,
        html(
          `<script src="${widget('fonts.js')}"></script><script src="http://frames.adnet.test:${webPort}/fonts.js"></script>`,
        ),
      );
    // radar-r7-2, eighth round: a page that measures one font all the time, and two long lists.
    case 'busy-fonts.test/':
      return send(
        200,
        html(`<script>
          const busy = document.createElement('canvas').getContext('2d');
          busy.font = '12px "Busy"';
          for (let i = 0; i < 6000; i++) busy.measureText('x');
        </script><script src="${widget('many-fonts.js')}"></script><script src="http://frames.adnet.test:${webPort}/fonts.js"></script>`),
      );
    // radar-r9-1: a service that measures each font 300 times, before and after another.
    case 'repeat-first.test/':
    case 'repeat-last.test/': {
      const scripts = [widget('repeat-fonts.js'), `http://frames.adnet.test:${webPort}/fonts.js`];
      if (host === 'repeat-last.test') scripts.reverse();
      return send(200, html(scripts.map((src) => `<script src="${src}"></script>`).join('')));
    }
    case 'widget.vendor.test/repeat-fonts.js':
      return send(200, fontProbe(60, 300), { 'content-type': 'text/javascript' });
    case 'widget.vendor.test/many-fonts.js':
      return send(200, fontProbe(500), { 'content-type': 'text/javascript' });
    case 'widget.vendor.test/fonts.js':
      return send(200, fontProbe(40), { 'content-type': 'text/javascript' });
    // radar-r7-3: a call whose media another site's script adds, beside a widget that probes.
    case 'call.test/':
      return send(
        200,
        html(`<script src="http://frames.adnet.test:${webPort}/call.js"></script><script>
          (async () => {
            const pc = new RTCPeerConnection();
            addAudio(pc);
            pc.onicecandidate = () => {};
            await pc.setLocalDescription(await pc.createOffer());
          })();
        </script>${frame('rtc.html')}`),
      );
    case 'frames.adnet.test/call.js':
      return send(200, `window.addAudio = (pc) => pc.addTransceiver('audio');`, {
        'content-type': 'text/javascript',
      });
    case 'widget.vendor.test/rtc.html':
      return send(
        200,
        html(`<script>
          (async () => {
            const pc = new RTCPeerConnection();
            pc.createDataChannel('x');
            pc.onicecandidate = (e) => e.candidate?.candidate;
            await pc.setLocalDescription(await pc.createOffer());
          })();
        </script>`),
      );
    case 'widget.vendor.test/emptychild.html':
      return send(200, html('<iframe></iframe>'));
    // radar-r4-1: an ad opens a popup whose URL starts with credentials that look like the site.
    case 'credpop.test/':
      return send(
        200,
        html(`<iframe src="http://frames.adnet.test:${webPort}/credpop.html"></iframe>`),
      );
    case 'frames.adnet.test/credpop.html':
      return send(
        200,
        html(
          `<script>window.open('http://credpop.test:' + '0'.repeat(2200) + '@frames.adnet.test:${webPort}/credchild.html');</script>`,
        ),
      );
    case 'frames.adnet.test/credchild.html':
      return send(
        200,
        html(`<iframe srcdoc="${attr(PROBE_DOC)}"></iframe><iframe src="${PROBE_DATA}"></iframe>`),
      );
    // radar-2: one harmless call of the site, or of a vendor, beside code that fingerprints.
    case 'mix-fonts.test/':
      return send(200, html(`<script>${fontProbe(1)}</script>${frame('fonts.html')}`));
    case 'widget.vendor.test/fonts.html':
      return send(200, html(`<script>${fontProbe(60)}</script>`));
    case 'mix-canvas.test/':
      return send(
        200,
        html(`<canvas id="chart" width="120" height="40"></canvas><script>
          const chart = document.getElementById('chart');
          chart.getContext('2d').fillRect(0, 0, 60, 20);
          chart.toDataURL();
        </script>${frame('frame.html')}`),
      );
    case 'mix-vendor.test/':
      return send(
        200,
        html(
          `<script src="${widget('label.js')}"></script><script src="http://frames.adnet.test:${webPort}/fonts.js"></script>`,
        ),
      );
    case 'widget.vendor.test/label.js':
      return send(200, fontProbe(1), { 'content-type': 'text/javascript' });
    case 'frames.adnet.test/fonts.js':
      return send(200, fontProbe(60), { 'content-type': 'text/javascript' });
    case 'tojson.test/':
      return send(
        200,
        html(`<script>Array.prototype.toJSON = function () { return '[]'; };</script>${PROBE_DOC}`),
      );
    // radar-r5-2: a widget embeds a page of the site, and runs its code in that page's own child
    // frame: at a data: URL, written into an about:blank document, or as a batch it forges there.
    case 'nest-data.test/':
    case 'nest-blank.test/':
    case 'nest-forged.test/':
      return send(200, html(`<iframe src="${widget('nest.html')}?${host}"></iframe>`));
    case 'nest-data.test/inner.html':
    case 'nest-blank.test/inner.html':
    case 'nest-forged.test/inner.html':
      return send(200, html('no fingerprinting here <iframe></iframe>'));
    case 'widget.vendor.test/nest.html':
      return send(
        200,
        html(`<script>
          const site = location.search.slice(1);
          const f = document.createElement('iframe');
          f.src = 'http://' + site + ':${webPort}/inner.html';
          f.onload = () => {
            const child = f.contentWindow.frames[0];
            if (site === 'nest-data.test') { child.location = '${PROBE_DATA}'; return; }
            child.location = 'about:blank';
            setTimeout(() => {
              if (site === 'nest-forged.test') {
                child.__nunchiRadarEmit(${JSON.stringify(forgedBatch('f1f1f1f1f1f1f1f1', 'SITE'))}.replaceAll('SITE', 'http://' + site + ':${webPort}/'));
              } else { child.document.write(${PROBE_DOC_JS}); child.document.close(); }
            }, 300);
          };
          document.body.append(f);
        </script>`),
      );
    default:
      return send(200, html(`page ${host}`));
  }
}

const rankOf = (host: string) => SITES.indexOf(host) + 1;
const t = (host: string): Target => ({
  rank: rankOf(host),
  domain: host,
  url: `http://${host}:${webPort}/`,
});

describe('placement of inline code (radar-2, radar-r3-3)', () => {
  let report: Report;
  let runDir = '';
  const record = async (host: string) => {
    const key = (await readdir(join(runDir, 'sites'))).find(
      (k) => Number(k.split('-')[0]) === rankOf(host),
    );
    return JSON.parse(
      await readFile(join(runDir, 'sites', key as string, 'site.json'), 'utf8'),
    ) as SiteRecord;
  };
  const site = (host: string) => report.sites.find((s) => s.rank === rankOf(host));
  const canvas = (host: string): ReportScript[] =>
    site(host)?.findings.find((f) => f.technique === 'canvas')?.scripts ?? [];
  const at = (host: string, p: string) => `http://${host}:${webPort}/${p}`;

  const options = (outDir: string, targets: Target[]): CrawlOptions => ({
    targets,
    outDir,
    concurrency: 4,
    timeoutMs: 8000,
    settleMs: 1500,
    deadlineMarginMs: 2000,
    allowRemote: false,
    respectRobots: true,
    headless: true,
    sandbox,
    vendors: [
      { id: 'widget', name: 'Widget Vendor', hosts: ['vendor.test'], source: 'test' },
      { id: 'adnet', name: 'AdNet', hosts: ['adnet.test'], source: 'test' },
    ],
    blocklistFiles: [],
    list: { id: 'placement' },
    egress: egress(),
  });

  beforeAll(async () => {
    web = createServer(handleWeb);
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
    webPort = (web.address() as AddressInfo).port;
    const outDir = await mkdtemp(join(tmpdir(), 'radar-placement-'));
    dirs.push(outDir);
    const blocklist = join(outDir, 'list.txt');
    await writeFile(blocklist, '||vendor.test^\n');
    runDir = join(outDir, 'run');
    ({ report } = await crawl({ ...options(runDir, SITES.map(t)), blocklistFiles: [blocklist] }));
  }, 300_000);

  afterAll(async () => {
    web.closeAllConnections();
    await new Promise<void>((resolve) => web.close(() => resolve()));
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  it("never counts code of another site's frame, popup or page as the site's own", () => {
    const own = ['own.test', 'srcdoc-own.test', 'helper.test', 'tojson.test'];
    const thirdParty = SITES.filter((host) => !own.includes(host));
    for (const host of thirdParty) {
      const s = site(host);
      expect(s?.status, host).toBe('ok');
      expect(s?.firstPartyFingerprinting, host).toBe(false);
      for (const finding of s?.findings ?? []) {
        for (const script of finding.scripts) {
          expect(FIRST_PARTY_SERVINGS, `${host} ${script.url}`).not.toContain(script.serving);
        }
      }
    }
  });

  it("places a widget frame's code, and code it ran in documents it made, with the widget", () => {
    for (const host of ['v1.test', 'v2.test', 'v4.test', 'v6.test']) {
      expect(canvas(host).length, host).toBeGreaterThan(0);
      for (const script of canvas(host)) {
        expect(script, host).toMatchObject({
          serving: 'third-party-frame',
          vendor: { id: 'widget' },
          blocklist: { servedUrlListed: true, rule: '||vendor.test^' },
        });
      }
    }
  });

  // Round 4: the widget or the page could have sent the frame to data:, so neither is named; nor
  // is the widget for one in its child frame, which the page may navigate too (radar-r6-3).
  it("leaves a frame's data: document after the widget's, or inside it, to no one (path a)", () => {
    for (const host of ['v3.test', 'v11.test', 'v10.test', 'v12.test', 'hide-data.test']) {
      expect(canvas(host), host).toEqual([
        expect.objectContaining({ url: PROBE_DATA, serving: 'unknown-document' }),
      ]);
      expect(canvas(host)[0]?.vendor, host).toBeUndefined();
    }
  });

  // Review finding radar-r4-1: the frame's later pages were taken for its earlier documents'.
  it("does not credit the site with a widget's code whose child later showed the site's page", () => {
    const scripts = canvas('3ds.test');
    expect(scripts).toContainEqual(
      expect.objectContaining({
        serving: 'third-party-frame',
        documentUrl: at('acs.vendor.test', 'challenge.html'),
        vendor: expect.objectContaining({ id: 'widget' }),
      }),
    );
    // The site's own page, put into the widget's child by the widget, is not counted either way.
    expect(scripts).toContainEqual(
      expect.objectContaining({ url: at('3ds.test', 'return.html'), serving: 'unknown-document' }),
    );
  });

  it("names no one for a page's code in the child of a widget's frame (radar-r6-3)", () => {
    const blanks = ['hide-blank.test', 'hide-lazy.test', 'hide-srcdoc.test', 'hide-datachild.test'];
    for (const host of blanks) {
      expect(canvas(host), host).toEqual([
        expect.objectContaining({ url: at(host, ''), serving: 'unknown-document' }),
      ]);
    }
    for (const host of [...blanks, 'hide-data.test']) {
      expect(site(host)?.vendors, host).toEqual([]);
    }
  });

  it("does not take a popup's credentials for the site (radar-r4-1)", async () => {
    const held = (await record('credpop.test')).frames ?? [];
    expect(held.filter((f) => f.page > 0).length).toBeGreaterThan(1);
    for (const frame of held) {
      for (const url of [...frame.urls, frame.container ?? '', frame.top ?? '']) {
        expect(url).not.toContain('credpop.test:0');
      }
    }
    const scripts = canvas('credpop.test');
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      expect(['third-party-page', 'unknown-document']).toContain(script.serving);
      expect(JSON.stringify(script)).not.toContain('credpop.test:0');
    }
  });

  it('names neither the site nor a vendor for a harmless call beside a fingerprinter (radar-2)', () => {
    for (const host of ['mix-fonts.test', 'mix-canvas.test']) {
      const s = site(host);
      expect(s?.findings[0], host).toMatchObject({ confidence: 'high', notAttributed: 1 });
      expect(s?.findings[0]?.scripts, host).toMatchObject([{ serving: 'third-party-frame' }]);
      expect(s?.vendors, host).toMatchObject([{ id: 'widget' }]);
      expect(s?.firstPartyFingerprinting, host).toBe(false);
    }
    expect(site('mix-vendor.test')?.vendors).toMatchObject([{ id: 'adnet' }]);
    expect(site('mix-vendor.test')?.findings[0]?.scripts).toMatchObject([
      { url: at('frames.adnet.test', 'fonts.js') },
    ]);
  });

  it('names both of two services that measure the same fonts (radar-r7-2)', () => {
    const s = site('two-fonts.test');
    expect(s?.vendors.map((v) => v.id)).toEqual(['adnet', 'widget']);
    expect(s?.findings[0]?.scripts.map((x) => [x.vendor?.id, x.calls])).toEqual([
      ['widget', 40],
      ['adnet', 60],
    ]);
    expect(s?.findings[0]?.notAttributed).toBeUndefined();
  });

  it('names both whatever else measures fonts, and how many (radar-r7-2)', () => {
    const s = site('busy-fonts.test');
    expect(s?.vendors.map((v) => v.id)).toEqual(['adnet', 'widget']);
    expect(s?.findings[0]?.scripts.map((x) => [x.vendor?.id, x.calls])).toEqual([
      ['widget', 500],
      ['adnet', 60],
    ]);
    // A repeat of what is known is no loss.
    expect(s?.suppressedCalls).toEqual({});
  });

  it('names both when one measures each font many times (radar-r9-1)', () => {
    for (const host of ['repeat-first.test', 'repeat-last.test']) {
      const s = site(host);
      expect(
        s?.vendors.map((v) => v.id),
        host,
      ).toEqual(['adnet', 'widget']);
      expect(
        s?.findings[0]?.scripts.map((x) => x.calls),
        host,
      ).toEqual([60, 60]);
      expect(s?.suppressedCalls, host).toEqual({});
    }
  });

  it('does not take a call beside a probing widget for a probe of the site (radar-r7-3)', () => {
    const s = site('call.test');
    expect(s?.findings.map((f) => f.id)).toEqual(['webrtc.ice-probe']);
    expect(s?.findings[0]?.scripts.map((x) => x.url)).toEqual([
      at('widget.vendor.test', 'rtc.html'),
    ]);
    expect(s?.firstPartyFingerprinting).toBe(false);
  });

  // As full Chromium (`--headful`) has them.
  it('knows the origin of a document that writes in a process of its own (radar-r11-1)', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'radar-isolated-'));
    dirs.push(outDir);
    const { report: isolated } = await crawl({
      ...options(join(outDir, 'run'), [{ ...t('isolated.test'), rank: 1 }]),
      launch: { args: ['--site-per-process'] },
    });
    const scripts = isolated.sites[0]?.findings.find((f) => f.technique === 'canvas')?.scripts;
    expect(scripts).toEqual([
      expect.objectContaining({
        serving: 'third-party-frame',
        vendor: expect.objectContaining({ id: 'widget' }),
      }),
    ]);
  }, 60_000);

  it('hears the observer on a page that defines Array.prototype.toJSON', () => {
    expect(canvas('tojson.test')).toEqual([expect.objectContaining({ serving: 'inline' })]);
  });

  it("does not credit the site with code below a page of it inside a widget's frame", () => {
    for (const host of ['nest-data.test', 'nest-blank.test', 'nest-forged.test']) {
      expect(canvas(host).length, host).toBeGreaterThan(0);
      for (const script of canvas(host)) expect(script.serving, host).toBe('unknown-document');
    }
  });

  it('credits the site with its own code in a helper frame an ad loads into later', () => {
    expect(canvas('helper.test')).toEqual([
      expect.objectContaining({ url: at('helper.test', ''), serving: 'inline' }),
    ]);
    expect(site('helper.test')?.vendors).toEqual([]);
    expect(site('helper.test')?.firstPartyFingerprinting).toBe(true);
  });

  it("does not count a redirect hop's site as the site's own (path b)", async () => {
    expect((await record('hop.test')).preflight.chain).toContain(at('bounce.vendor.test', 'b'));
    expect(canvas('hop.test')).toEqual([
      expect.objectContaining({
        url: at('bounce.vendor.test', 'frame.html'),
        serving: 'third-party-frame',
        vendor: expect.objectContaining({ id: 'widget' }),
      }),
    ]);
  });

  it('does not count a page the visit moved on to, nor its frames (path c)', async () => {
    expect((await record('v15.test')).finalUrl).toBe(at('login.vendor.test', 'signin'));
    expect(canvas('v15.test')).toEqual([
      expect.objectContaining({
        url: at('login.vendor.test', 'frame.html'),
        serving: 'third-party-frame',
      }),
    ]);
  });

  it('places a forged batch with the frame that sent it, not the URL it claims (path d)', async () => {
    const v14 = await record('v14.test');
    const forged = v14.documentFrames?.find((d) => d.id === FORGED_ID);
    expect(forged?.frame).toBeGreaterThan(0);
    // Chromium tells who called the binding, whatever the batch says.
    expect(forged?.origin).toBe(`http://widget.vendor.test:${webPort}`);
    expect(forged?.url).toBeUndefined();
    // Sent while the frame showed the widget's page: not the site's, whatever it claims.
    expect(canvas('v14.test')).toEqual([
      expect.objectContaining({ url: at('v14.test', ''), serving: 'unknown-document' }),
    ]);
  });

  it('completes the run and its report when a frame reports under object-key ids (radar-r3-1)', async () => {
    expect(report.sites).toHaveLength(SITES.length);
    const v16 = await record('v16.test');
    expect(v16.status).toBe('ok');
    expect(v16.documentFrames?.map((d) => d.id)).not.toContain('constructor');
    expect(canvas('v16.test')).toEqual([]);
  });

  it('places popups and documents others wrote without counting them as the site', () => {
    for (const script of canvas('v8.test')) {
      expect(['third-party-page', 'unknown-document']).toContain(script.serving);
    }
    for (const host of ['v9.test', 'v13.test']) {
      for (const script of canvas(host)) {
        expect(['third-party', 'third-party-frame'], host).toContain(script.serving);
      }
    }
    for (const script of canvas('v7.test')) {
      expect(['third-party-frame', 'unknown-document']).toContain(script.serving);
    }
  });

  it("counts the site's own frames and about:blank documents as its own", async () => {
    const own = canvas('own.test');
    expect(own.length).toBeGreaterThanOrEqual(3);
    // A data: document has an opaque origin: nothing says which page made it.
    for (const script of own) {
      const expected = script.url === PROBE_DATA ? 'unknown-document' : 'inline';
      expect(script.serving, script.url).toBe(expected);
    }
    expect(own.map((s) => s.url)).toEqual(
      expect.arrayContaining([at('static.own.test', 'frame.html'), PROBE_DATA]),
    );
    expect(site('own.test')?.firstPartyFingerprinting).toBe(true);
  });

  it('takes the document of a srcdoc call from the finding, not from other srcdoc frames (radar-r3-3)', () => {
    expect(canvas('srcdoc-own.test')).toEqual([
      expect.objectContaining({ url: 'about:srcdoc', serving: 'inline' }),
    ]);
    expect(canvas('srcdoc-own.test')[0]?.vendor).toBeUndefined();
    expect(site('srcdoc-own.test')?.vendors).toEqual([]);
    expect(site('srcdoc-own.test')?.firstPartyFingerprinting).toBe(true);
    expect(canvas('srcdoc-two.test')).toEqual([
      expect.objectContaining({
        url: 'about:srcdoc',
        serving: 'third-party-frame',
        documentUrl: at('captcha.vendor.test', 'c.html'),
        vendor: expect.objectContaining({ id: 'widget' }),
      }),
    ]);
    expect(site('srcdoc-two.test')?.vendors.map((v) => v.id)).toEqual(['widget']);
  });
});
