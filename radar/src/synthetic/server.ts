/**
 * Local HTTP server for the synthetic web, bound to 127.0.0.1 on a free port. Sites and vendors
 * are told apart by the Host header; the browser maps `*.example` and `*.test` to 127.0.0.1.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CnameResolver } from '../serving.ts';
import { SCRIPTS, type ScriptName } from './scripts.ts';
import {
  CNAME_HOST_PREFIX,
  CNAME_TARGET,
  pageHtml,
  type SyntheticSite,
  syntheticSites,
  vendorScriptPath,
} from './sites.ts';

export interface SyntheticWeb {
  port: number;
  sites: SyntheticSite[];
  urlTemplate: string;
  siteList: string;
  resolveCname: CnameResolver;
  close(): Promise<void>;
}

export async function startSyntheticWeb(count: number): Promise<SyntheticWeb> {
  const sites = syntheticSites(count);
  const byDomain = new Map(sites.map((site) => [site.domain, site]));
  let port = 0;

  const vendorRoutes = new Map<string, ScriptName>();
  for (const name of Object.keys(SCRIPTS) as ScriptName[]) {
    const { host, path } = vendorScriptPath(name);
    vendorRoutes.set(`${host}${path}`, name);
  }

  const handle = (request: IncomingMessage, response: ServerResponse) => {
    const host = (request.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
    const path = new URL(request.url ?? '/', 'http://x').pathname;
    const send = (status: number, type: string, body: string) => {
      response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
      response.end(body);
    };
    const script = (name: ScriptName) => send(200, 'text/javascript', SCRIPTS[name].code);

    if (path === '/c' || path === '/collect') return send(204, 'text/plain', '');
    if (path === '/robots.txt' || path === '/favicon.ico') return send(404, 'text/plain', '');

    const vendor = vendorRoutes.get(`${host}${path}`);
    if (vendor) return script(vendor);

    if (host.startsWith(CNAME_HOST_PREFIX) && path === '/fp.js') return script('alpha');

    const site = byDomain.get(host);
    if (site) {
      if (path === '/') return send(site.status, 'text/html; charset=utf-8', pageHtml(site, port));
      const copy = site.scripts.find((s) => new URL(s.url(site, port)).pathname === path);
      if (copy) return script(copy.script);
    }
    send(404, 'text/plain', 'not found');
  };

  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;

  return {
    port,
    sites,
    urlTemplate: `http://{domain}:${port}/`,
    siteList: `${sites.map((s) => `${s.rank},${s.domain}`).join('\n')}\n`,
    // The CNAME subdomains of the synthetic sites point at the vendor's edge host.
    resolveCname: async (host) => (host.startsWith(CNAME_HOST_PREFIX) ? [CNAME_TARGET] : []),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
