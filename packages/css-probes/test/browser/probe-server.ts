import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import { type DecodeResult, decode } from '../../src/decode.js';
import { embedMarkup } from '../../src/generate.js';
import type { CatalogDocument } from '../../src/types.js';

/** The newest generated catalog, the document the capture server loads (version 2 holds 1). */
export const catalog: CatalogDocument = JSON.parse(
  readFileSync(new URL('../../generated/nunchi-css.v2.json', import.meta.url), 'utf8'),
);

/** A host page around the probe markup. */
export interface HostPage {
  /** The host's author CSS. */
  css?: string;
  /** The host's `<html lang>`. */
  lang?: string;
  /** A language the host switches to after load, as a locale switch does. */
  switchLang?: string;
  /** Host markup before the probes. */
  html?: string;
  /** The host page's Content-Security-Policy header. */
  csp?: string;
  /** Places the probes 3000px down the page, out of the viewport. */
  below?: boolean;
}

/** What one page load of the probes gave. */
export interface Reading extends DecodeResult {
  /** The measurement intervals that loaded, sorted: `measure.serif-ch.790-810`, ... */
  measures: string[];
}

/**
 * A local stand-in for the capture server's probe endpoints: it serves host pages with the
 * catalog's markup and stylesheet, records the `h/<bit>` loads of each page and decodes them.
 */
export class ProbeServer {
  private readonly server: http.Server;
  private readonly hosts = new Map<string, HostPage>();
  private readonly hits = new Map<string, number[]>();
  private runs = 0;
  origin = '';

  private constructor() {
    this.server = http.createServer((req, res) => this.serve(req, res));
  }

  static async start(): Promise<ProbeServer> {
    const s = new ProbeServer();
    await new Promise<void>((resolve) => s.server.listen(0, '127.0.0.1', resolve));
    s.origin = `http://127.0.0.1:${(s.server.address() as AddressInfo).port}`;
    return s;
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Opens a host page with the probes, waits until their loads settle and decodes them. */
  async read(page: Page, host: HostPage = {}): Promise<Reading> {
    const run = `r${(this.runs++).toString(36)}`;
    this.hosts.set(run, host);
    this.hits.set(run, []);
    await page.goto(`${this.origin}/p/${run}`);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    if (host.switchLang !== undefined) {
      await page.waitForFunction((l) => document.documentElement.lang === l, host.switchLang);
    }
    // Container queries and font fallbacks load after layout: wait until loads came and then none
    // for 1 s (at most 20 s). The server's own record decides, not 'networkidle', which Playwright's
    // Firefox sometimes never reports on the first page of a browser.
    const loads = this.hits.get(run) ?? [];
    let seen = -1;
    for (let quiet = 0, i = 0; quiet < 2 && i < 40; i++) {
      await page.waitForTimeout(500);
      quiet = loads.length > 0 && loads.length === seen ? quiet + 1 : 0;
      seen = loads.length;
    }
    const result = decode(catalog, loads);
    const measures = [...new Set(loads)]
      .map((b) => catalog.bits[b]?.id ?? `?${b}`)
      .filter((id) => id.startsWith('measure.'))
      .sort();
    return { ...result, measures };
  }

  private serve(req: http.IncomingMessage, res: http.ServerResponse): void {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    let m = /^\/p\/([a-z0-9]+)$/.exec(path);
    const host = m?.[1] ? this.hosts.get(m[1]) : undefined;
    if (m?.[1] && host) {
      const lang = host.lang === undefined ? '' : ` lang="${host.lang}"`;
      const sw =
        host.switchLang === undefined
          ? ''
          : `<script>setTimeout(()=>{document.documentElement.lang=${JSON.stringify(host.switchLang)}},700)</script>`;
      const stylesheet = `/cp/${m[1]}/${catalog.version}/s.css`;
      // As the capture server and the SDK embed it: the frame links the page's stylesheet URL.
      let probes = embedMarkup(catalog.html, stylesheet);
      if (host.below) {
        probes = `<div style="height:3000px"></div><div style="position:relative">${probes}</div>`;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        ...(host.csp === undefined ? {} : { 'content-security-policy': host.csp }),
      });
      res.end(
        `<!doctype html><html${lang}><head><meta charset="utf-8"><title>host</title>` +
          `<link rel="stylesheet" href="${stylesheet}"><style>${host.css ?? ''}</style>` +
          `</head><body><p>Host page text.</p>${host.html ?? ''}${probes}${sw}</body></html>`,
      );
      return;
    }
    m = /^\/cp\/([a-z0-9]+)\/(\d+)\/s\.css$/.exec(path);
    if (m && Number(m[2]) !== catalog.version) m = null;
    if (m) {
      res.writeHead(200, {
        'content-type': 'text/css; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(catalog.stylesheet);
      return;
    }
    m = /^\/cp\/([a-z0-9]+)\/\d+\/h\/(\d+)$/.exec(path);
    if (m?.[1] && m[2]) {
      this.hits.get(m[1])?.push(Number(m[2]));
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  }
}

/** Measurement groups (`measure.serif-ch`) that loaded more than one interval. */
export function doubleLoads(measures: string[]): string[] {
  const count = new Map<string, number>();
  for (const id of measures) {
    const group = id.slice(0, id.lastIndexOf('.'));
    count.set(group, (count.get(group) ?? 0) + 1);
  }
  return [...count].filter(([, n]) => n > 1).map(([g]) => g);
}
