/**
 * Certificates on robots.txt and pre-flight requests, against loopback servers only (review finding
 * radar-r2-4). Node does not fetch an intermediate certificate that a server left out; Radar does,
 * from the URL the certificate names, and must never come to trust anything it should not on the
 * way. The certificates are made here (certs.ts) for synthetic `.test` names that resolve to
 * 127.0.0.1; `aia.test` stands for a CA's server and `internal.test` for a local service.
 */

import type { X509Certificate } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext, type SecureContext } from 'node:tls';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ISSUER_LOG, issuerRequestLogger } from '../../src/crawl.ts';
import type { EgressPolicy } from '../../src/egress.ts';
import { egressGet, TlsVerificationError } from '../../src/http-client.ts';
import { preflight } from '../../src/preflight.ts';
import { RobotsChecker } from '../../src/robots.ts';
import { RunStore } from '../../src/store.ts';
import {
  caIssuerUrls,
  findMissingIssuers,
  MAX_ISSUER_FETCHES,
  parseCertificates,
} from '../../src/tls-issuers.ts';
import {
  emptyRecord,
  issuerLog,
  MAX_ISSUER_REQUESTS,
  robotsStatus,
  type VisitOptions,
  visitSite,
} from '../../src/visit.ts';
import { makeAuthority, makeCertificate, newKey, type TestAuthority } from './certs.ts';

let aia: Server;
let internal: Server;
let web: HttpsServer;
let aiaPort = 0;
let internalPort = 0;
let webPort = 0;
/** A port nothing listens on. */
let closedPort = 0;
let roots: string[] = [];
let root: TestAuthority;
let intermediate: TestAuthority;

/** Paths requested from the CA's server and requests that reached the web server's handler. */
const aiaHits: string[] = [];
const webHits: string[] = [];
let internalConnections = 0;
const issuerFiles = new Map<string, Buffer | string>();
const contexts = new Map<string, SecureContext>();

const policy: EgressPolicy = {
  resolve: async (host) => {
    if (host.endsWith('.test')) return ['127.0.0.1'];
    throw new Error(`ENOTFOUND ${host}`);
  },
  allowLocal: (host, port) => {
    if (host === 'internal.test') return false;
    if (host === 'aia.test') return port === aiaPort;
    return port === webPort || port === closedPort;
  },
};

async function listen(server: Server | HttpsServer): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

const issuerUrl = (path: string) => `http://aia.test:${aiaPort}${path}`;
const page = (host: string, path = '/') => `https://${host}:${webPort}${path}`;
const fetched = (path: string) => aiaHits.filter((hit) => hit === path).length;
const requestsTo = (host: string) => webHits.filter((hit) => hit.startsWith(`${host}/`));

interface SiteSpec {
  /** "CA Issuers" URLs in the site's certificate. */
  caIssuers?: string[];
  /** Certificates the server sends after its own. */
  sends?: X509Certificate[];
  /** The name in the certificate, when it is not the site's. */
  certifiedName?: string;
  notAfter?: Date;
}

/** A site on the web server whose certificate `issuer` signed. */
function serve(host: string, issuer: TestAuthority, spec: SiteSpec = {}) {
  const { publicKey, privateKey } = newKey();
  const leaf = makeCertificate({
    subject: host,
    publicKey,
    issuer,
    dns: [spec.certifiedName ?? host],
    ...(spec.caIssuers ? { caIssuers: spec.caIssuers } : {}),
    ...(spec.notAfter ? { notAfter: spec.notAfter } : {}),
  });
  contexts.set(
    host,
    createSecureContext({
      key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      cert: [leaf, ...(spec.sends ?? [])].map((cert) => cert.toString()).join('\n'),
    }),
  );
  return leaf;
}

const options = (timeoutMs = 2000) => ({
  policy,
  userAgent: 'NunchiRadar/test',
  timeoutMs,
  maxBodyBytes: 1024,
  roots,
});

const checker = () =>
  new RobotsChecker({
    policy,
    agent: 'NunchiRadar',
    userAgent: 'NunchiRadar/test',
    timeoutMs: 2000,
    roots,
  });

/** The certificate error a request to `url` ends in. */
async function refusal(url: string, timeoutMs?: number): Promise<TlsVerificationError> {
  const error = await egressGet(url, options(timeoutMs)).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(TlsVerificationError);
  return error as TlsVerificationError;
}

beforeAll(async () => {
  aia = createHttpServer((req, res) => {
    const path = req.url ?? '/';
    aiaHits.push(path);
    if (path === '/never.crt') return;
    const file = issuerFiles.get(path);
    if (file === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not here');
      return;
    }
    res.writeHead(200).end(file);
  });
  internal = createHttpServer((_req, res) => res.end('INTERNAL-SECRET-TOKEN'));
  internal.on('connection', () => {
    internalConnections += 1;
  });
  aiaPort = await listen(aia);
  internalPort = await listen(internal);
  const unused = createHttpServer();
  closedPort = await listen(unused);
  await new Promise<void>((resolve) => unused.close(() => resolve()));

  const day = 24 * 3600 * 1000;
  root = makeAuthority('Radar Test Root');
  roots = [root.cert.toString()];
  intermediate = makeAuthority('Radar Test Intermediate', root);
  const second = makeAuthority('Radar Test Intermediate 2', intermediate, {
    caIssuers: [issuerUrl('/first-of-two.crt')],
  });
  // Same name as the intermediate and signed by the trusted root, but another key.
  const imposter = makeAuthority('Radar Test Intermediate', root);
  const rogueRoot = makeAuthority('Rogue Root');
  const rogue = makeAuthority('Rogue Intermediate', rogueRoot, {
    caIssuers: [issuerUrl('/rogue-root.crt')],
  });
  const notCa = makeAuthority('Not A CA', root, { ca: false });
  const stale = makeAuthority('Stale Intermediate', root, {
    notBefore: new Date(Date.now() - 20 * day),
    notAfter: new Date(Date.now() - 10 * day),
  });

  issuerFiles.set('/int.crt', intermediate.cert.raw);
  issuerFiles.set('/int.pem', `${rogueRoot.cert.toString()}\n${intermediate.cert.toString()}`);
  issuerFiles.set('/first-of-two.crt', intermediate.cert.raw);
  issuerFiles.set('/second-of-two.crt', second.cert.raw);
  issuerFiles.set('/for-other-name.crt', intermediate.cert.raw);
  issuerFiles.set('/imposter.crt', imposter.cert.raw);
  issuerFiles.set('/rogue.crt', rogue.cert.raw);
  issuerFiles.set('/rogue-root.crt', rogueRoot.cert.raw);
  issuerFiles.set('/not-ca.crt', notCa.cert.raw);
  issuerFiles.set('/stale.crt', stale.cert.raw);
  issuerFiles.set('/page.crt', '<!doctype html><title>Not found</title>');
  for (const path of [
    '/noted.crt',
    '/noted-robots.crt',
    '/noted-hop.crt',
    '/noted-visit.crt',
    '/noted-pre.crt',
  ]) {
    issuerFiles.set(path, intermediate.cert.raw);
  }

  serve('incomplete.test', intermediate, { caIssuers: [issuerUrl('/int.crt')] });
  serve('noted.test', intermediate, { caIssuers: [issuerUrl('/noted.crt')] });
  serve('noted-robots.test', intermediate, { caIssuers: [issuerUrl('/noted-robots.crt')] });
  serve('noted-hop.test', intermediate, { caIssuers: [issuerUrl('/noted-hop.crt')] });
  serve('noted-visit.test', intermediate, { caIssuers: [issuerUrl('/noted-visit.crt')] });
  serve('noted-pre.test', intermediate, { caIssuers: [issuerUrl('/noted-pre.crt')] });
  serve('shared.test', intermediate, { caIssuers: [issuerUrl('/int.crt')] });
  serve('pem.test', intermediate, { caIssuers: [issuerUrl('/int.pem')] });
  serve('two.test', second, { caIssuers: [issuerUrl('/second-of-two.crt')] });
  serve('second-url.test', intermediate, {
    caIssuers: [issuerUrl('/gone-first.crt'), issuerUrl('/int.crt')],
  });
  serve('other-name.test', intermediate, {
    caIssuers: [issuerUrl('/for-other-name.crt')],
    certifiedName: 'elsewhere.test',
  });
  serve('complete.test', intermediate, { sends: [intermediate.cert] });

  serve('no-url.test', intermediate);
  serve('https-url.test', intermediate, { caIssuers: [`https://aia.test:${aiaPort}/int.crt`] });
  serve('gone.test', intermediate, { caIssuers: [issuerUrl('/gone.crt')] });
  serve('page.test', intermediate, { caIssuers: [issuerUrl('/page.crt')] });
  serve('imposter.test', intermediate, { caIssuers: [issuerUrl('/imposter.crt')] });
  serve('rogue.test', rogue, { caIssuers: [issuerUrl('/rogue.crt')] });
  serve('self-made.test', rogueRoot, { caIssuers: [issuerUrl('/rogue-root.crt')] });
  serve('not-ca.test', notCa, { caIssuers: [issuerUrl('/not-ca.crt')] });
  serve('stale.test', stale, { caIssuers: [issuerUrl('/stale.crt')] });
  serve('never.test', intermediate, { caIssuers: [issuerUrl('/never.crt')] });
  serve('local-url.test', intermediate, {
    caIssuers: [`http://internal.test:${internalPort}/int.crt`],
  });

  serve('expired.test', intermediate, {
    sends: [intermediate.cert],
    notAfter: new Date(Date.now() - day),
  });
  serve('wrong-name.test', intermediate, {
    sends: [intermediate.cert],
    certifiedName: 'elsewhere.test',
  });
  serve('untrusted.test', rogue, { sends: [rogue.cert, rogueRoot.cert] });

  web = createHttpsServer(
    { SNICallback: (servername, done) => done(null, contexts.get(servername)) },
    (req, res) => {
      const host = (req.headers.host ?? '').replace(/:\d+$/, '');
      const path = req.url ?? '/';
      webHits.push(`${host}${path}`);
      if (path === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('User-agent: *\nDisallow: /private\n');
        return;
      }
      if (path === '/hop') {
        res.writeHead(302, { location: `https://complete.test:${webPort}/landing` }).end();
        return;
      }
      if (path === '/to-local') {
        res.writeHead(302, { location: `http://internal.test:${internalPort}/` }).end();
        return;
      }
      res.end('page');
    },
  );
  webPort = await listen(web);
});

afterAll(async () => {
  for (const server of [aia, internal, web]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('a server that leaves its intermediate certificate out', () => {
  it('has its robots.txt read once the issuer its certificate names is fetched', async () => {
    const robots = checker();
    expect(await robots.check(page('incomplete.test'))).toMatchObject({
      allowed: true,
      status: 200,
      reason: 'rules',
    });
    expect(await robots.check(page('incomplete.test', '/private/x'))).toMatchObject({
      allowed: false,
      reason: 'rules',
    });
    // Another site of the same CA needs no second fetch of the issuer.
    expect((await egressGet(page('shared.test'), options())).status).toBe(200);
    expect(fetched('/int.crt')).toBe(1);
  });

  it('has its redirect chain checked before the browser visits it', async () => {
    const result = await preflight(page('incomplete.test', '/hop'), {
      policy,
      userAgent: 'NunchiRadar/test',
      timeoutMs: 2000,
      robots: checker(),
      roots,
    });
    expect(result).toEqual({
      kind: 'ok',
      chain: [page('incomplete.test', '/hop'), page('complete.test', '/landing')],
    });
  });

  it('is reached when two intermediates are missing', async () => {
    expect((await egressGet(page('two.test'), options())).status).toBe(200);
    expect(fetched('/second-of-two.crt')).toBe(1);
    expect(fetched('/first-of-two.crt')).toBe(1);
  });

  it('is reached when the issuer is served as PEM, or by the second URL only', async () => {
    expect((await egressGet(page('pem.test'), options())).status).toBe(200);
    expect((await egressGet(page('second-url.test'), options())).status).toBe(200);
    expect(fetched('/gone-first.crt')).toBe(1);
  });

  it('still has to prove the host name once the chain is complete', async () => {
    const error = await refusal(page('other-name.test'));
    expect(error.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
    expect(fetched('/for-other-name.crt')).toBe(1);
    expect(requestsTo('other-name.test')).toEqual([]);
  });

  it('needs no fetch when it sends the whole chain', async () => {
    const before = aiaHits.length;
    expect((await egressGet(page('complete.test'), options())).status).toBe(200);
    expect(aiaHits.length).toBe(before);
  });
});

describe('a chain that cannot be completed', () => {
  const cases: [host: string, why: string][] = [
    ['no-url.test', 'names no http URL for its issuer'],
    ['https-url.test', 'names no http URL for its issuer'],
    ['gone.test', 'HTTP 404'],
    ['page.test', 'not a certificate in DER or PEM'],
    ['imposter.test', 'the certificate there did not issue imposter.test'],
    ['rogue.test', 'the certificate there is a root that is not trusted'],
    ['self-made.test', 'the certificate there is a root that is not trusted'],
    ['not-ca.test', 'the certificate there is not a CA certificate'],
    ['stale.test', 'the certificate there is outside its validity period'],
  ];

  it.each(cases)('%s is refused: %s', async (host, why) => {
    const error = await refusal(page(host));
    expect(error.code).toBe('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
    expect(error.message).toContain(`the certificate of ${host}:${webPort} did not verify`);
    expect(error.message).toContain(why);
    // The connection that reads the chain sends no request.
    expect(requestsTo(host)).toEqual([]);
  });

  it('is reported apart from a robots.txt that cannot be reached', async () => {
    const robots = checker();
    const tls = await robots.check(page('rogue.test'));
    expect(tls).toMatchObject({ allowed: false, reason: 'tls', url: page('rogue.test') });
    expect(tls.error).toContain('is a root that is not trusted');
    expect(robotsStatus(tls)).toBe('robots-tls-error');
    const down = await robots.check(`https://down.test:${closedPort}/`);
    expect(down).toMatchObject({ allowed: false, reason: 'unreachable' });
    expect(robotsStatus(down)).toBe('robots-unreachable');
  });

  it('does not let a certificate point Radar at a local address', async () => {
    const error = await refusal(page('local-url.test'));
    expect(error.message).toContain('blocked by the network policy');
    expect(error.message).toContain('loopback');
    expect(internalConnections).toBe(0);
  });

  it('has one deadline for the request and the fetch of the issuer', async () => {
    const started = Date.now();
    const error = await refusal(page('never.test'), 400);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(error.message).toContain('timeout after 400 ms');
  });

  it('gives up on a chain with too many missing certificates', async () => {
    const authorities = [intermediate];
    for (let i = 0; i < MAX_ISSUER_FETCHES; i++) {
      const above = authorities[authorities.length - 1] as TestAuthority;
      authorities.push(
        makeAuthority(`Deep ${i}`, above, { caIssuers: [`http://aia.test/${i}.crt`] }),
      );
    }
    const lowest = authorities[authorities.length - 1] as TestAuthority;
    const leaf = makeCertificate({
      subject: 'deep.test',
      publicKey: newKey().publicKey,
      issuer: lowest,
      caIssuers: [`http://aia.test/${MAX_ISSUER_FETCHES}.crt`],
    });
    // Each URL answers with the certificate one step up, the last one with the intermediate that
    // the trusted root issued: one certificate more is missing than Radar fetches.
    const asked: string[] = [];
    const search = {
      roots,
      fetch: async (url: string) => {
        asked.push(url);
        const index = Number(/(\d+)\.crt$/.exec(url)?.[1]);
        return (authorities[index] as TestAuthority).cert.raw;
      },
    };
    await expect(findMissingIssuers({ ...search, chain: [leaf] })).rejects.toThrow(
      `more than ${MAX_ISSUER_FETCHES} issuer certificates are missing`,
    );
    expect(asked).toHaveLength(MAX_ISSUER_FETCHES);
    // With the lowest authority sent by the server, the same chain is within the limit.
    const found = await findMissingIssuers({ ...search, chain: [leaf, lowest.cert] });
    expect(found).toHaveLength(MAX_ISSUER_FETCHES);
  });
});

describe('a certificate that does not verify for another reason', () => {
  const cases: [host: string, code: string][] = [
    ['expired.test', 'CERT_HAS_EXPIRED'],
    ['wrong-name.test', 'ERR_TLS_CERT_ALTNAME_INVALID'],
    ['untrusted.test', 'SELF_SIGNED_CERT_IN_CHAIN'],
  ];

  it.each(cases)('%s is refused with %s and no fetch', async (host, code) => {
    const before = aiaHits.length;
    const error = await refusal(page(host));
    expect(error.code).toBe(code);
    expect(aiaHits.length).toBe(before);
    expect(requestsTo(host)).toEqual([]);
    const decision = await checker().check(page(host));
    expect(decision).toMatchObject({ allowed: false, reason: 'tls' });
    expect(robotsStatus(decision)).toBe('robots-tls-error');
  });
});

describe('reading the issuer URL and the issuer', () => {
  it('takes http URLs only', () => {
    const cert = makeCertificate({
      subject: 'urls.test',
      publicKey: newKey().publicKey,
      issuer: intermediate,
      caIssuers: [
        'https://ca.example/a.crt',
        'ldap://ca.example/cn=a',
        'http://user:secret@ca.example/b.crt',
        'http://ca.example/c.crt',
        'file:///etc/passwd',
      ],
    });
    expect(caIssuerUrls(cert)).toEqual(['http://ca.example/c.crt']);
    expect(caIssuerUrls(intermediate.cert)).toEqual([]);
  });

  it('parses DER and PEM, and nothing else', () => {
    const der = intermediate.cert.raw;
    const pem = `${root.cert.toString()}\n${intermediate.cert.toString()}`;
    expect(parseCertificates(der).map((c) => c.fingerprint256)).toEqual([
      intermediate.cert.fingerprint256,
    ]);
    expect(parseCertificates(Buffer.from(pem)).map((c) => c.fingerprint256)).toEqual([
      root.cert.fingerprint256,
      intermediate.cert.fingerprint256,
    ]);
    expect(parseCertificates(Buffer.from('<html>404</html>'))).toEqual([]);
    expect(parseCertificates(Buffer.alloc(0))).toEqual([]);
  });
});

describe('the issuer requests a visit records (AIA decision 1)', () => {
  it('tells each URL it requests, not one it knows or the network policy refuses', async () => {
    const requested: string[] = [];
    const noting = { ...options(), onIssuerRequest: (url: string) => requested.push(url) };
    expect((await egressGet(page('noted.test'), noting)).status).toBe(200);
    expect(requested).toEqual([issuerUrl('/noted.crt')]);
    expect((await egressGet(page('noted.test'), noting)).status).toBe(200);
    expect(fetched('/noted.crt')).toBe(1);
    await expect(egressGet(page('local-url.test'), noting)).rejects.toThrow(
      'blocked by the network policy',
    );
    expect(requested).toEqual([issuerUrl('/noted.crt')]);
  });

  it("tells the visit that fetched an origin's robots.txt, not one that reused it", async () => {
    const robots = checker();
    const first: string[] = [];
    const second: string[] = [];
    const page1 = await robots.forVisit((url) => first.push(url)).check(page('noted-robots.test'));
    const page2 = await robots
      .forVisit((url) => second.push(url))
      .check(page('noted-robots.test', '/other'));
    expect([page1.allowed, page2.allowed]).toEqual([true, true]);
    expect(first).toEqual([issuerUrl('/noted-robots.crt')]);
    expect(second).toEqual([]);
  });

  it('tells the requests of the redirect pre-flight', async () => {
    const requested: string[] = [];
    const result = await preflight(page('noted-hop.test', '/hop'), {
      policy,
      userAgent: 'NunchiRadar/test',
      timeoutMs: 2000,
      roots,
      onIssuerRequest: (url) => requested.push(url),
    });
    expect(result.kind).toBe('ok');
    expect(requested).toEqual([issuerUrl('/noted-hop.crt')]);
  });

  it('writes them into the record of the visit that made them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'radar-issuers-'));
    try {
      const store = await RunStore.open(dir);
      const logged: string[] = [];
      // Both visits end before the browser would be used: robots.txt disallows the page, and the
      // pre-flight finds a redirect to a local address.
      const visit = (host: string, path: string, robots: RobotsChecker | undefined) => {
        const options: VisitOptions = {
          observer: { code: '', sha256: '' },
          egress: policy,
          routePolicy: { allowHosts: [] },
          robots,
          userAgent: 'NunchiRadar/test',
          timeoutMs: 2000,
          settleMs: 0,
          deadlineMarginMs: 1000,
          resolveCname: async () => [],
          contextOptions: {},
          roots,
          onIssuerRequest: (url) => logged.push(url),
        };
        const target = { rank: 1, domain: host, url: page(host, path) };
        return visitSite({} as Browser, target, store, options);
      };
      const refused = await visit('noted-visit.test', '/private/x', checker());
      expect(refused).toMatchObject({
        status: 'skipped-robots',
        issuerRequests: [issuerUrl('/noted-visit.crt')],
      });
      const blocked = await visit('noted-pre.test', '/to-local', undefined);
      expect(blocked).toMatchObject({
        status: 'blocked-by-policy',
        issuerRequests: [issuerUrl('/noted-pre.crt')],
      });
      // The run-wide log heard both.
      expect(logged).toEqual([issuerUrl('/noted-visit.crt'), issuerUrl('/noted-pre.crt')]);
      expect(internalConnections).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Review finding radar-r4-4: a robots.txt fetch can outlive the visit that started it.
  it('logs every request run-wide, also one made after the visit record was written', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'radar-issuers-'));
    try {
      const store = await RunStore.open(dir);
      const target = { rank: 7, domain: 'late.test', url: 'https://late.test/' };
      const record = emptyRecord(target, 0);
      const note = issuerLog(record, issuerRequestLogger(store, () => undefined)(target));
      note('http://aia.test/one.crt');
      // The visit's record is written here; a fetch still running asks for another issuer.
      const written = JSON.parse(JSON.stringify(record));
      note('http://aia.test/late.crt');
      expect(written.issuerRequests).toEqual(['http://aia.test/one.crt']);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const rows = await store.readJsonl<{ url: string; rank: number; domain: string }>(ISSUER_LOG);
      expect(rows.map((row) => [row.url, row.rank, row.domain])).toEqual([
        ['http://aia.test/one.crt', 7, 'late.test'],
        ['http://aia.test/late.crt', 7, 'late.test'],
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps a bounded list of cut URLs in the visit record', () => {
    const record = emptyRecord({ rank: 1, domain: 'a.test', url: 'https://a.test/' }, 0);
    const note = issuerLog(record);
    expect(record.issuerRequests).toBeUndefined();
    note(`http://aia.test/${'a'.repeat(5000)}`);
    for (let i = 0; i < MAX_ISSUER_REQUESTS + 5; i++) note(`http://aia.test/${i}.crt`);
    expect(record.issuerRequests).toHaveLength(MAX_ISSUER_REQUESTS);
    expect(record.issuerRequests?.[0]).toHaveLength(2048);
    expect(record.issuerRequests?.[1]).toBe('http://aia.test/0.crt');
  });
});
