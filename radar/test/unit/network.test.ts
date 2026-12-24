/**
 * The network path outside the browser, against loopback servers only: the filtering proxy, the
 * robots.txt checker and the redirect pre-flight (review findings radar-1, radar-4, radar-7).
 * Synthetic `.test` names resolve to 127.0.0.1; only the "site" server's port is allowed for the
 * site names, so `internal.test` and 127.0.0.1 itself stand for the operator's local services.
 */

import {
  createServer,
  type IncomingMessage,
  request,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  type AddressInfo,
  connect,
  createServer as createTcpServer,
  type Server as TcpServer,
} from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type EgressPolicy,
  exemptionFor,
  systemResolver,
  withExemptions,
} from '../../src/egress.ts';
import { egressGet } from '../../src/http-client.ts';
import { preflight } from '../../src/preflight.ts';
import { type FilteringProxy, PROXY_MARKER, startFilteringProxy } from '../../src/proxy.ts';
import { RobotsChecker } from '../../src/robots.ts';

const SITE_HOSTS = new Set([
  'site.test',
  'dl.test',
  'redir.test',
  'down.test',
  'missing.test',
  'slow.test',
  'loop.test',
  'other.test',
]);

let site: Server;
let internal: Server;
/** Answers with status lines Node's client parser accepts but `writeHead` rejects. */
let raw: TcpServer;
let rawPort = 0;
let sitePort = 0;
let internalPort = 0;
const internalHits: string[] = [];
let internalConnections = 0;
const siteHits: string[] = [];

const policy: EgressPolicy = {
  resolve: async (host) => {
    if (host.endsWith('.test')) return ['127.0.0.1'];
    throw new Error(`ENOTFOUND ${host}`);
  },
  allowLocal: (host, port) =>
    (SITE_HOSTS.has(host) && port === sitePort) || (host === 'raw.test' && port === rawPort),
};

function handleSite(req: IncomingMessage, res: ServerResponse) {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  const path = req.url ?? '/';
  siteHits.push(`${host}${path}`);
  const send = (status: number, body: string, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'text/plain', ...headers });
    res.end(body);
  };
  const local = `http://127.0.0.1:${internalPort}`;
  if (path === '/robots.txt') {
    switch (host) {
      case 'dl.test':
        return send(200, 'User-agent: *\nDisallow: /private\n', {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="robots.txt"',
        });
      case 'redir.test':
        return send(302, '', { location: `${local}/robots-secret` });
      case 'down.test':
        return send(503, 'down');
      case 'loop.test':
        return send(302, '', { location: '/robots.txt' });
      case 'other.test':
        return send(200, 'User-agent: *\nDisallow: /\n');
      case 'slow.test': {
        res.writeHead(200, { 'content-type': 'text/plain' });
        const timer = setInterval(() => res.write('#'), 100);
        res.on('close', () => clearInterval(timer));
        return;
      }
      default:
        return send(404, 'no robots.txt');
    }
  }
  if (path === '/to-local') return send(302, '', { location: `${local}/internal-admin` });
  if (path === '/to-other')
    return send(301, '', { location: `http://other.test:${sitePort}/landing` });
  if (path === '/to-internal-name') {
    return send(302, '', { location: `http://internal.test:${internalPort}/admin` });
  }
  send(200, 'hello');
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

beforeAll(async () => {
  site = createServer(handleSite);
  internal = createServer((req, res) => {
    internalHits.push(req.url ?? '');
    res.end('INTERNAL-SECRET-TOKEN');
  });
  internal.on('connection', () => {
    internalConnections += 1;
  });
  sitePort = await listen(site);
  internalPort = await listen(internal);
  raw = createTcpServer((socket) => {
    socket.on('data', (data) => {
      const path = /^GET (\S+)/.exec(data.toString('latin1'))?.[1] ?? '';
      const status =
        path === '/bad-status' ? '099 OK' : path === '/bad-reason' ? 'O\x01K' : '200 OK';
      const line = path === '/bad-reason' ? `200 ${status}` : status;
      socket.end(`HTTP/1.1 ${line}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`);
    });
    socket.on('error', () => socket.destroy());
  });
  await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', resolve));
  rawPort = (raw.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => raw.close(() => resolve()));
  for (const server of [site, internal]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const nothingReachedInternal = () => {
  expect(internalHits).toEqual([]);
  expect(internalConnections).toBe(0);
};

const checker = () =>
  new RobotsChecker({
    policy,
    agent: 'NunchiRadar',
    userAgent: 'NunchiRadar/test',
    timeoutMs: 500,
  });

describe('robots.txt checker', () => {
  it('reads a robots.txt served as a download (radar-4)', async () => {
    const robots = checker();
    expect(await robots.check(`http://dl.test:${sitePort}/`)).toMatchObject({
      allowed: true,
      status: 200,
      reason: 'rules',
    });
    expect(await robots.check(`http://dl.test:${sitePort}/private/x`)).toMatchObject({
      allowed: false,
      reason: 'rules',
    });
  });

  it('refuses a robots.txt redirect to a local address without fetching it (radar-1)', async () => {
    const decision = await checker().check(`http://redir.test:${sitePort}/`);
    expect(decision).toMatchObject({ allowed: false, reason: 'blocked' });
    expect(decision.error).toContain('loopback');
    nothingReachedInternal();
  });

  it('tells unreachable, missing and looping files apart', async () => {
    const robots = checker();
    expect(await robots.check(`http://down.test:${sitePort}/`)).toMatchObject({
      allowed: false,
      reason: 'unreachable',
      status: 503,
    });
    expect(await robots.check(`http://missing.test:${sitePort}/`)).toMatchObject({
      allowed: true,
      reason: 'missing',
      status: 404,
    });
    expect(await robots.check(`http://loop.test:${sitePort}/`)).toMatchObject({
      allowed: false,
      reason: 'unreachable',
      error: 'more than five redirects',
    });
    const started = Date.now();
    expect(await robots.check(`http://slow.test:${sitePort}/`)).toMatchObject({
      allowed: false,
      reason: 'unreachable',
    });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('fetches each origin once and answers synchronously afterwards', async () => {
    const robots = checker();
    const url = `http://other.test:${sitePort}/a`;
    expect(robots.peek(url)).toBeUndefined();
    const before = siteHits.filter((h) => h === 'other.test/robots.txt').length;
    await Promise.all([robots.check(url), robots.check(`http://other.test:${sitePort}/b`)]);
    expect(siteHits.filter((h) => h === 'other.test/robots.txt').length).toBe(before + 1);
    expect(robots.peek(url)).toMatchObject({ allowed: false, reason: 'rules', url });
  });
});

describe('redirect pre-flight', () => {
  const options = { policy, userAgent: 'NunchiRadar/test', timeoutMs: 1000 };

  it('stops before requesting a redirect to a local address (radar-1)', async () => {
    const result = await preflight(`http://site.test:${sitePort}/to-local`, options);
    expect(result).toMatchObject({
      kind: 'blocked',
      url: `http://127.0.0.1:${internalPort}/internal-admin`,
      address: '127.0.0.1',
      target: 'loopback',
    });
    const named = await preflight(`http://site.test:${sitePort}/to-internal-name`, options);
    expect(named).toMatchObject({ kind: 'blocked', address: '127.0.0.1' });
    nothingReachedInternal();
  });

  it('checks robots.txt of every hop before requesting it (radar-4)', async () => {
    const robots = checker();
    const before = siteHits.filter((h) => h === 'other.test/landing').length;
    const result = await preflight(`http://site.test:${sitePort}/to-other`, { ...options, robots });
    expect(result).toMatchObject({
      kind: 'robots',
      decision: { allowed: false, reason: 'rules', url: `http://other.test:${sitePort}/landing` },
      chain: [`http://site.test:${sitePort}/to-other`],
    });
    expect(siteHits.filter((h) => h === 'other.test/landing').length).toBe(before);
    // With robots.txt, the local hop is refused when its robots.txt is fetched.
    const local = await preflight(`http://site.test:${sitePort}/to-local`, { ...options, robots });
    expect(local).toMatchObject({ kind: 'robots', decision: { reason: 'blocked' } });
    nothingReachedInternal();
  });

  it('ends the chain where a caller stops it, without requesting that hop', async () => {
    const before = siteHits.filter((h) => h.startsWith('other.test/')).length;
    const result = await preflight(`http://site.test:${sitePort}/to-other`, {
      ...options,
      stopAt: (url) => new URL(url).hostname !== 'site.test',
    });
    expect(result).toEqual({
      kind: 'ok',
      chain: [`http://site.test:${sitePort}/to-other`, `http://other.test:${sitePort}/landing`],
    });
    expect(siteHits.filter((h) => h.startsWith('other.test/')).length).toBe(before);
  });

  it('returns the chain of an allowed page', async () => {
    expect(await preflight(`http://site.test:${sitePort}/`, options)).toEqual({
      kind: 'ok',
      chain: [`http://site.test:${sitePort}/`],
    });
  });

  it('reads headers only, with one deadline for the whole exchange', async () => {
    const result = await egressGet(`http://site.test:${sitePort}/`, {
      ...options,
      maxBodyBytes: 0,
    });
    expect(result.status).toBe(200);
    expect(result.body.length).toBe(0);
    await expect(
      egressGet(`http://slow.test:${sitePort}/robots.txt`, {
        ...options,
        timeoutMs: 400,
        maxBodyBytes: 1000,
      }),
    ).rejects.toThrow(/timeout/);
  });
});

/** Sends raw bytes to the proxy and returns what comes back until the head ends or the socket closes. */
function exchange(proxy: FilteringProxy, data: string, readBody = false): Promise<string> {
  const port = Number(new URL(proxy.url).port);
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(data));
    let received = '';
    socket.on('data', (chunk) => {
      received += chunk.toString('latin1');
      if (!readBody && received.includes('\r\n\r\n')) {
        socket.destroy();
        resolve(received);
      }
    });
    socket.on('error', reject);
    socket.on('close', () => resolve(received));
  });
}

function proxiedGet(proxy: FilteringProxy, url: string) {
  const port = Number(new URL(proxy.url).port);
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>(
    (resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: url, headers: { host: new URL(url).host } },
        (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        },
      );
      req.on('error', reject);
      req.end();
    },
  );
}

describe('filtering proxy', () => {
  let proxy: FilteringProxy;

  beforeAll(async () => {
    proxy = await startFilteringProxy(policy);
  });

  afterAll(async () => {
    await proxy.close();
  });

  it('forwards requests to allowed hosts and records where they went', async () => {
    const response = await proxiedGet(proxy, `http://site.test:${sitePort}/`);
    expect(response).toMatchObject({ status: 200, body: 'hello' });
    expect(response.headers[PROXY_MARKER]).toBeUndefined();
    expect(proxy.connections()).toContainEqual({
      host: 'site.test',
      port: sitePort,
      addresses: ['127.0.0.1'],
    });
  });

  it('passes redirects through and refuses the local hop itself (radar-1)', async () => {
    const hop = await proxiedGet(proxy, `http://site.test:${sitePort}/to-local`);
    expect(hop.status).toBe(302);
    const refused = await proxiedGet(proxy, `http://127.0.0.1:${internalPort}/internal-admin`);
    expect(refused.status).toBe(403);
    expect(refused.headers[PROXY_MARKER]).toBe('blocked');
    const named = await proxiedGet(proxy, `http://internal.test:${internalPort}/admin`);
    expect(named.status).toBe(403);
    expect(proxy.blocked).toContainEqual({
      url: `http://internal.test:${internalPort}/admin`,
      target: 'loopback',
      kind: 'http',
      address: '127.0.0.1',
      via: 'proxy',
    });
    expect(proxy.decisionFor('internal.test')).toMatchObject({ ok: false, reason: 'blocked' });
    nothingReachedInternal();
  });

  it('refuses tunnels and WebSocket upgrades to local addresses (WebRTC TCP, wss)', async () => {
    const tunnel = await exchange(
      proxy,
      `CONNECT 127.0.0.1:${internalPort} HTTP/1.1\r\nHost: 127.0.0.1:${internalPort}\r\n\r\n`,
    );
    expect(tunnel).toMatch(/^HTTP\/1\.1 403/);
    expect(tunnel).toContain(`${PROXY_MARKER}: blocked`);
    const upgrade = await exchange(
      proxy,
      `GET http://internal.test:${internalPort}/ HTTP/1.1\r\nHost: internal.test:${internalPort}\r\n` +
        'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    expect(upgrade).toMatch(/^HTTP\/1\.1 403/);
    const unknown = await exchange(proxy, 'CONNECT nowhere.example:443 HTTP/1.1\r\n\r\n');
    expect(unknown).toMatch(/^HTTP\/1\.1 502/);
    expect(proxy.blocked.filter((b) => b.kind === 'connect')).toHaveLength(1);
    nothingReachedInternal();
  });

  // Review finding radar-r2-2: one malformed status line ended the whole crawler process.
  it('refuses upstream status lines it cannot pass on, without throwing', async () => {
    const ok = await proxiedGet(proxy, `http://raw.test:${rawPort}/fine`);
    expect(ok).toMatchObject({ status: 200, body: 'ok' });
    // A reason phrase is never passed on, so a broken one does no harm.
    const reason = await proxiedGet(proxy, `http://raw.test:${rawPort}/bad-reason`);
    expect(reason).toMatchObject({ status: 200, body: 'ok' });
    // A status Node cannot write is refused.
    const status = await proxiedGet(proxy, `http://raw.test:${rawPort}/bad-status`);
    expect(status.status).toBe(502);
    expect(status.headers[PROXY_MARKER]).toBe('upstream-error');
  });

  it('opens tunnels to allowed hosts', async () => {
    const response = await exchange(
      proxy,
      `CONNECT site.test:${sitePort} HTTP/1.1\r\nHost: site.test:${sitePort}\r\n\r\n` +
        `GET / HTTP/1.1\r\nHost: site.test\r\nConnection: close\r\n\r\n`,
      true,
    );
    expect(response).toMatch(/^HTTP\/1\.1 200 Connection Established/);
    expect(response).toContain('hello');
  });
});

// Review finding radar-r2-6: `localhost` resolves to 127.0.0.1 and ::1; a dev server may listen on
// ::1 only.
describe('local target listening on ::1 only', () => {
  let v6: Server | undefined;
  let port = 0;

  beforeAll(async () => {
    const server = createServer((_req, res) => res.end('v6 only'));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '::1', resolve);
      });
      v6 = server;
      port = (server.address() as AddressInfo).port;
    } catch {
      // No IPv6 loopback on this machine.
    }
  });

  afterAll(async () => {
    v6?.closeAllConnections();
    await new Promise<void>((resolve) => (v6 ? v6.close(() => resolve()) : resolve()));
  });

  it('is reached by robots.txt and pre-flight requests and through the proxy', async (context) => {
    if (!v6) context.skip();
    const local = withExemptions({ resolve: systemResolver, allowLocal: () => false }, [
      exemptionFor(`http://localhost:${port}/`),
    ]);
    const direct = await egressGet(`http://localhost:${port}/robots.txt`, {
      policy: local,
      userAgent: 'NunchiRadar/test',
      timeoutMs: 2000,
      maxBodyBytes: 100,
    });
    expect(direct.body.toString()).toBe('v6 only');
    const proxy = await startFilteringProxy(local);
    try {
      const forwarded = await proxiedGet(proxy, `http://localhost:${port}/`);
      expect(forwarded).toMatchObject({ status: 200, body: 'v6 only' });
      const tunnel = await exchange(
        proxy,
        `CONNECT localhost:${port} HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n` +
          'GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
        true,
      );
      expect(tunnel).toMatch(/^HTTP\/1\.1 200 Connection Established/);
      expect(tunnel).toContain('v6 only');
    } finally {
      await proxy.close();
    }
  });
});
