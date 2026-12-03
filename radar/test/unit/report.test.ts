/**
 * The report is rebuilt from stored evidence only. These tests write a small run directory by hand
 * (no browser) and check the derived report.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PageEvent } from '@nunchi/extension/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunInfo } from '../../src/crawl.ts';
import { buildReport } from '../../src/report.ts';
import { renderMarkdown } from '../../src/report-markdown.ts';
import type { ScriptRecord } from '../../src/scripts.ts';
import { RunStore } from '../../src/store.ts';
import { DEFAULT_VENDORS, type VendorRule } from '../../src/vendors.ts';
import { emptyRecord, type SiteRecord } from '../../src/visit.ts';

const VENDOR_CODE = 'window.__vendor = 1;';
const VENDOR_URL = 'https://cdn.vendor.test/fp.js';

let dir: string;
let store: RunStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'radar-report-'));
  store = await RunStore.open(dir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function event(
  seq: number,
  script: string,
  kind: PageEvent['kind'],
  data: Record<string, unknown>,
  doc: string,
  top = true,
): PageEvent {
  return {
    seq,
    t: seq * 10,
    kind,
    api:
      kind === 'canvas.readback'
        ? 'HTMLCanvasElement.toDataURL'
        : 'WebGLRenderingContext.getParameter',
    script: { url: script, line: 1, col: seq },
    data,
    doc: { id: `doc-${doc}`, url: doc, top },
  };
}

const canvas = (seq: number, script: string, doc: string, top = true) =>
  event(
    seq,
    script,
    'canvas.readback',
    {
      canvas: 1,
      method: 'toDataURL',
      context: '2d',
      width: 220,
      height: 30,
      text: true,
      connected: false,
      offscreen: false,
    },
    doc,
    top,
  );

async function writeSite(
  rank: number,
  domain: string,
  events: PageEvent[],
  scripts: ScriptRecord[],
  extra: Partial<SiteRecord> = {},
): Promise<void> {
  const key = store.siteKey({ rank, domain });
  const record: SiteRecord = {
    ...emptyRecord({ rank, domain, url: `https://${domain}/` }, Date.parse('2026-12-02')),
    finalUrl: `https://${domain}/`,
    httpStatus: 200,
    durationMs: 1000,
    events: events.length,
    documents: 1,
    robots: { allowed: true, status: 404, reason: 'missing' },
    ...extra,
  };
  await store.writeJson(store.sitePath(key, 'site.json'), record);
  await store.writeJsonl(store.sitePath(key, 'events.jsonl'), events);
  await store.writeJson(store.sitePath(key, 'scripts.json'), scripts);
}

const TEST_VENDORS: VendorRule[] = [
  { id: 'vendor', name: 'Vendor', hosts: ['vendor.test'], source: 'test' },
];

async function writeRun(
  blocklist: string | readonly string[] | undefined,
  vendors: readonly VendorRule[] = TEST_VENDORS,
): Promise<void> {
  const blocklists = [];
  const texts =
    blocklist === undefined ? [] : typeof blocklist === 'string' ? [blocklist] : blocklist;
  for (const [i, text] of texts.entries()) {
    const file = `inputs/blocklist-${i + 1}-test.txt`;
    await store.writeText(file, text);
    blocklists.push({ file, sha256: 'x' });
  }
  await store.writeJson('inputs/vendors.json', vendors);
  const run: RunInfo = {
    radarVersion: '0.1.0',
    detectorVersion: '0.1.0',
    observerSha256: 'a'.repeat(64),
    browser: { name: 'chromium', version: '1' },
    userAgent: 'test',
    startedAt: '2026-12-02T00:00:00.000Z',
    finishedAt: '2026-12-02T00:01:00.000Z',
    list: { id: 'test-list' },
    targets: 3,
    options: {
      concurrency: 1,
      timeoutMs: 1,
      settleMs: 1,
      respectRobots: true,
      allowRemote: false,
      headless: true,
      sandbox: true,
    },
    vendors: 'inputs/vendors.json',
    blocklists,
  };
  await store.writeJson('run.json', run);
}

async function seed(blocklist?: string): Promise<void> {
  const sha = await store.putBlob(new TextEncoder().encode(VENDOR_CODE));
  // Site 1 loads the vendor from its host; site 2 serves the same bytes itself; site 3 is clean.
  await writeSite(
    1,
    'one.example',
    [
      canvas(1, VENDOR_URL, 'https://one.example/'),
      event(
        2,
        VENDOR_URL,
        'webgl.param',
        { param: 'UNMASKED_RENDERER_WEBGL' },
        'https://one.example/',
      ),
    ],
    [{ url: VENDOR_URL, type: 'script', status: 200, sha256: sha, bytes: VENDOR_CODE.length }],
  );
  await writeSite(
    2,
    'two.example',
    [canvas(1, 'https://two.example/assets/x.js', 'https://two.example/')],
    [
      {
        url: 'https://two.example/assets/x.js',
        type: 'script',
        status: 200,
        sha256: sha,
        bytes: VENDOR_CODE.length,
      },
    ],
  );
  await writeSite(3, 'three.example', [], [], { status: 'http-error', httpStatus: 503 });
  await writeRun(blocklist);
}

describe('buildReport', () => {
  it('derives techniques, vendors (including copies served by the site) and serving', async () => {
    await seed('||cdn.vendor.test^\n');
    const report = await buildReport(store);
    expect(report.schema).toBe('nunchi.radar.report/v0');
    const [one, two, three] = report.sites;
    expect(one?.techniques).toEqual(['canvas', 'webgl']);
    expect(one?.vendors).toEqual([
      {
        id: 'vendor',
        name: 'Vendor',
        matchedBy: ['host'],
        servings: ['third-party'],
        avoidsListByFirstParty: false,
      },
    ]);
    expect(two?.vendors).toEqual([
      {
        id: 'vendor',
        name: 'Vendor',
        matchedBy: ['same-bytes'],
        servings: ['first-party'],
        avoidsListByFirstParty: true,
      },
    ]);
    expect(two?.firstPartyFingerprinting).toBe(true);
    expect(two?.findings[0]?.scripts[0]?.blocklist).toEqual({
      servedUrlListed: false,
      vendorHostListed: true,
      avoidsListByFirstParty: true,
    });
    expect(one?.findings[0]?.scripts[0]?.blocklist).toMatchObject({
      servedUrlListed: true,
      rule: '||cdn.vendor.test^',
    });
    expect(one?.findings[0]?.eventLines).toEqual([1]);
    expect(three).toMatchObject({ status: 'http-error', httpStatus: 503, techniques: [] });
    expect(report.summary).toMatchObject({
      sites: 3,
      completed: 3,
      statuses: { ok: 2, 'http-error': 1 },
      sitesWithFingerprinting: 2,
      firstPartyFingerprintingSites: 1,
      vendors: [{ id: 'vendor', sites: 2, firstPartySites: 1, avoidsListByFirstPartySites: 1 }],
    });
  });

  it('leaves block-list facts out when no list was supplied', async () => {
    await seed();
    const report = await buildReport(store);
    expect(report.sites[1]?.findings[0]?.scripts[0]?.blocklist).toBeUndefined();
    expect(report.sites[1]?.vendors[0]?.avoidsListByFirstParty).toBeNull();
  });

  it('writes deterministic JSON and Markdown that state observations only', async () => {
    await seed('||cdn.vendor.test^\n');
    const first = await buildReport(store);
    const second = await buildReport(store);
    expect({ ...second, generatedAt: '' }).toEqual({ ...first, generatedAt: '' });
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain('| 2 | two.example | ok (200) | Canvas | Vendor | yes |');
    expect(markdown).toContain(
      'It does not establish the purpose of the calls and is not a legal assessment.',
    );
    expect(markdown).toContain("URL not on the block lists, which list the vendor's own copy");
    for (const word of [/illegal/i, /unlawful/i, /violat/i, /spy/i, /malicious/i]) {
      expect(markdown).not.toMatch(word);
    }
    const findings = JSON.parse(
      await readFile(join(dir, 'sites/0000002-two.example/findings.json'), 'utf8'),
    );
    expect(findings[0].id).toBe('canvas.readback');
  });

  it('attributes inline code of a cross-site frame to the frame, not to the site (radar-2)', async () => {
    const frame = 'https://widget.vendor.test/frame.html';
    const sameSiteFrame = 'https://static.four.example/frame.html';
    await writeSite(
      4,
      'four.example',
      [
        // Inline code of a third-party widget frame, of a same-site frame and of the page.
        canvas(1, frame, frame, false),
        canvas(2, sameSiteFrame, sameSiteFrame, false),
        canvas(3, 'https://four.example/', 'https://four.example/'),
      ],
      [{ url: frame, type: 'document', status: 200 }],
    );
    await writeSite(5, 'five.example', [canvas(1, frame, frame, false)], []);
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    const [four, five] = report.sites;
    const scripts = four?.findings[0]?.scripts ?? [];
    expect(scripts.map((s) => [s.url, s.serving])).toEqual([
      [frame, 'third-party-frame'],
      [sameSiteFrame, 'inline'],
      ['https://four.example/', 'inline'],
    ]);
    // The frame's site is found by location, and the lists are checked for the frame URL.
    expect(scripts[0]?.vendor).toEqual({ id: 'vendor', name: 'Vendor', matchedBy: 'host' });
    expect(scripts[0]?.blocklist).toEqual({
      servedUrlListed: true,
      rule: '||vendor.test^',
      vendorHostListed: true,
      avoidsListByFirstParty: false,
    });
    // Code inline in the page has no URL of its own for the lists.
    expect(scripts[2]?.blocklist?.servedUrlListed).toBeNull();
    expect(five).toMatchObject({ techniques: ['canvas'], firstPartyFingerprinting: false });
    expect(five?.vendors).toEqual([
      {
        id: 'vendor',
        name: 'Vendor',
        matchedBy: ['host'],
        servings: ['third-party-frame'],
        avoidsListByFirstParty: false,
      },
    ]);
    expect(report.summary.firstPartyFingerprintingSites).toBe(1);
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain(
      `\`${frame}:1:1\`, inline in a third-party frame, Vendor (host), frame URL matches block-list rule \`||vendor.test^\``,
    );
    expect(markdown).toContain(
      '`https://four.example/:1:3`, inline, no URL of its own for the block lists',
    );
  });

  it('attributes srcdoc, about:blank and blob: frames to the frame that contains them (radar-2)', async () => {
    const widget = 'https://widget.vendor.test/frame.html';
    const page = 'https://six.example/';
    const inDoc = (e: PageEvent, id: string): PageEvent => ({ ...e, doc: { ...e.doc, id } });
    await writeSite(
      6,
      'six.example',
      [
        // A widget's srcdoc child, a blob: frame the widget created, and the page's own srcdoc.
        inDoc(canvas(1, 'about:srcdoc', 'about:srcdoc', false), 'widget-srcdoc'),
        canvas(
          2,
          'blob:https://widget.vendor.test/1f0c',
          'blob:https://widget.vendor.test/1f0c',
          false,
        ),
      ],
      [],
      { frameParents: { 'widget-srcdoc': [widget, page] } },
    );
    await writeSite(
      7,
      'seven.example',
      [inDoc(canvas(1, 'about:srcdoc', 'about:srcdoc', false), 'own-srcdoc')],
      [],
      { frameParents: { 'own-srcdoc': ['https://seven.example/'] } },
    );
    // No frame parents recorded for it (as in runs made before they were): nothing says whose
    // srcdoc document it was.
    await writeSite(8, 'eight.example', [canvas(1, 'about:srcdoc', 'about:srcdoc', false)], []);
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    const [six, seven, eight] = report.sites;
    expect(six?.findings[0]?.scripts.map((s) => [s.url, s.serving, s.documentUrl])).toEqual([
      ['about:srcdoc', 'third-party-frame', widget],
      ['blob:https://widget.vendor.test/1f0c', 'third-party-frame', 'https://widget.vendor.test/'],
    ]);
    expect(six?.findings[0]?.scripts[0]).toMatchObject({
      vendor: { id: 'vendor', matchedBy: 'host' },
      blocklist: { servedUrlListed: true, rule: '||vendor.test^', avoidsListByFirstParty: false },
    });
    expect(six?.firstPartyFingerprinting).toBe(false);
    expect(seven?.findings[0]?.scripts[0]?.serving).toBe('inline');
    expect(seven?.firstPartyFingerprinting).toBe(true);
    expect(eight?.findings[0]?.scripts[0]).toMatchObject({
      serving: 'unknown-document',
      blocklist: { servedUrlListed: null, avoidsListByFirstParty: false },
    });
    expect(eight?.findings[0]?.scripts[0]?.vendor).toBeUndefined();
    expect(eight?.firstPartyFingerprinting).toBe(false);
    expect(report.summary.firstPartyFingerprintingSites).toBe(1);
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain(
      `\`about:srcdoc:1:1\`, inline in a third-party frame, attributed to \`${widget}\`, Vendor (host), frame URL matches block-list rule \`||vendor.test^\``,
    );
    expect(markdown).toContain(
      '`about:srcdoc:1:1`, inline in a frame or page whose site Radar cannot tell, not checked against the block lists',
    );
  });

  it("keeps the target's inline code its own after the page navigated to another site (radar-r2-5)", async () => {
    await writeSite(
      9,
      'brand.example',
      [
        // The target's own top-level document, then a popup of an ad network.
        canvas(1, 'https://brand.example/', 'https://brand.example/'),
        canvas(2, 'https://ads.vendor.test/pop', 'https://ads.vendor.test/pop'),
      ],
      [],
      { url: 'https://brand.example/', finalUrl: 'https://www.brand-shop.example/' },
    );
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    const scripts = report.sites[0]?.findings[0]?.scripts ?? [];
    expect(scripts.map((s) => [s.url, s.serving])).toEqual([
      ['https://brand.example/', 'inline'],
      ['https://ads.vendor.test/pop', 'third-party-page'],
    ]);
    expect(scripts[0]?.blocklist?.servedUrlListed).toBeNull();
    expect(scripts[1]).toMatchObject({
      documentUrl: 'https://ads.vendor.test/pop',
      vendor: { id: 'vendor', matchedBy: 'host' },
      blocklist: { servedUrlListed: null, avoidsListByFirstParty: false },
    });
    expect(report.sites[0]?.firstPartyFingerprinting).toBe(true);
  });

  it("states the vendor's own copy only for copies served from the vendor's hosts (radar-5)", async () => {
    // Two sites serve their own Akamai sensor (a URL-pattern vendor without hosts); the list has a
    // rule for the first site only.
    const one = 'https://www.one.example/akam/13/abc';
    const two = 'https://www.two.example/akam/13/def';
    const sha = await store.putBlob(new TextEncoder().encode('sensor'));
    await writeSite(
      1,
      'www.one.example',
      [canvas(1, one, 'https://www.one.example/')],
      [{ url: one, type: 'script', status: 200, sha256: sha }],
    );
    await writeSite(
      2,
      'www.two.example',
      [canvas(1, two, 'https://www.two.example/')],
      [{ url: two, type: 'script', status: 200, sha256: sha }],
    );
    await writeRun('||one.example/akam/$script\n', DEFAULT_VENDORS);
    const report = await buildReport(store);
    const [first, second] = report.sites;
    expect(first?.findings[0]?.scripts[0]?.blocklist).toEqual({
      servedUrlListed: true,
      rule: '||one.example/akam/$script',
      vendorHostListed: null,
      avoidsListByFirstParty: false,
    });
    expect(second?.findings[0]?.scripts[0]?.vendor?.id).toBe('akamai');
    expect(second?.findings[0]?.scripts[0]?.blocklist).toEqual({
      servedUrlListed: false,
      vendorHostListed: null,
      avoidsListByFirstParty: null,
    });
    expect(report.summary.vendors).toEqual([
      {
        id: 'akamai',
        name: 'Akamai',
        sites: 2,
        firstPartySites: 2,
        avoidsListByFirstPartySites: 0,
      },
    ]);
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).not.toContain("which list the vendor's own copy");
  });

  it('evaluates all block lists of a run as one engine (radar-3)', async () => {
    await writeSite(
      1,
      'site.example',
      [canvas(1, VENDOR_URL, 'https://site.example/')],
      [{ url: VENDOR_URL, type: 'script', status: 200 }],
    );
    // The second list excepts the script on this site from the first list's rule.
    await writeRun([
      '||cdn.vendor.test^$script\n',
      '@@||cdn.vendor.test/fp.js$script,domain=site.example\n||other.test^$badfilter\n',
    ]);
    const report = await buildReport(store);
    expect(report.sites[0]?.findings[0]?.scripts[0]?.blocklist?.servedUrlListed).toBe(false);
    expect(report.blocklists).toEqual([
      { file: 'inputs/blocklist-1-test.txt', rules: 1, ignored: 0 },
      { file: 'inputs/blocklist-2-test.txt', rules: 1, ignored: 0 },
    ]);
  });

  it('carries the robots.txt decision and the new statuses into the report (radar-4)', async () => {
    await writeSite(1, 'wa.example', [], [], {
      status: 'skipped-robots',
      finalUrl: 'https://api.other.example/',
      robots: {
        allowed: false,
        status: 200,
        reason: 'rules',
        url: 'https://api.other.example/',
      },
      discarded: true,
    });
    await writeSite(2, 'down.example', [], [], {
      status: 'robots-unreachable',
      robots: {
        allowed: false,
        reason: 'unreachable',
        url: 'https://down.example/',
        error: 'connect ECONNREFUSED',
      },
    });
    await writeSite(3, 'local.example', [], [], {
      status: 'blocked-by-policy',
      error: 'http://127.0.0.1:8787/admin resolves to loopback address 127.0.0.1',
    });
    await writeSite(4, 'expired.example', [], [], {
      status: 'robots-tls-error',
      robots: {
        allowed: false,
        reason: 'tls',
        url: 'https://expired.example/',
        error:
          'the certificate of expired.example did not verify (CERT_HAS_EXPIRED: certificate has expired)',
      },
    });
    await writeRun(undefined);
    const report = await buildReport(store);
    expect(report.sites[0]).toMatchObject({
      status: 'skipped-robots',
      discarded: true,
      robots: { allowed: false, reason: 'rules', url: 'https://api.other.example/' },
    });
    expect(report.sites[1]?.robots).toMatchObject({ reason: 'unreachable' });
    expect(report.summary).toMatchObject({
      completed: 0,
      statuses: {
        'skipped-robots': 1,
        'robots-unreachable': 1,
        'blocked-by-policy': 1,
        'robots-tls-error': 1,
      },
    });
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain(
      '- 1. wa.example: skipped-robots, robots.txt disallows https://api.other.example/, which the visit reached; its evidence was discarded',
    );
    expect(markdown).toContain(
      '- 2. down.example: robots-unreachable, robots.txt for https://down.example/ could not be fetched (connect ECONNREFUSED)',
    );
    expect(markdown).toContain(
      '- 3. local.example: blocked-by-policy, http://127.0.0.1:8787/admin resolves to loopback address 127.0.0.1',
    );
    expect(markdown).toContain(
      '- 4. expired.example: robots-tls-error, robots.txt for https://expired.example/ could not be fetched: the certificate of expired.example did not verify (CERT_HAS_EXPIRED: certificate has expired)',
    );
  });

  it('describes the method a run recorded, including runs made before the proxy', async () => {
    await seed('||cdn.vendor.test^\n');
    await buildReport(store);
    const current = await readFile(join(dir, 'report.md'), 'utf8');
    expect(current).toContain('All browser traffic went through a filtering proxy');
    expect(current).toContain('Chromium ran with its sandbox.');
    const run = await store.readJson<RunInfo>('run.json');
    delete run.options.sandbox;
    await store.writeJson('run.json', run);
    await buildReport(store);
    const legacy = await readFile(join(dir, 'report.md'), 'utf8');
    expect(legacy).toContain('robots.txt was checked for the home page only.');
    expect(legacy).toContain('Chromium ran without its sandbox (Radar before its first review)');
    expect(legacy).not.toContain('filtering proxy');
  });

  it('stores blobs once per content', async () => {
    const a = await store.putBlob(new TextEncoder().encode('same'));
    const b = await store.putBlob(new TextEncoder().encode('same'));
    expect(a).toBe(b);
    await writeFile(join(dir, 'x'), '');
    expect((await store.readBlob(a)).toString()).toBe('same');
  });
});

describe('a visit whose evidence was discarded', () => {
  it('adds nothing to the report, even when evidence files are there', async () => {
    const sha = await store.putBlob(new TextEncoder().encode(VENDOR_CODE));
    const script = { url: VENDOR_URL, type: 'script', status: 200, sha256: sha } as const;
    // The crawler writes no evidence for such a visit. Files of one (an older run, files put back
    // by hand) must not be read.
    await writeSite(
      1,
      'wa.example',
      [canvas(1, VENDOR_URL, 'https://api.other.example/')],
      [script],
      {
        status: 'skipped-robots',
        finalUrl: 'https://api.other.example/',
        robots: {
          allowed: false,
          status: 200,
          reason: 'rules',
          url: 'https://api.other.example/',
        },
        discarded: true,
      },
    );
    // The same bytes served by another site itself: with the discarded visit's script they would
    // be attributed to the vendor as identical bytes.
    const own = 'https://two.example/assets/fp.js';
    await writeSite(
      2,
      'two.example',
      [canvas(1, own, 'https://two.example/')],
      [{ ...script, url: own }],
    );
    await writeRun(undefined);
    const report = await buildReport(store);
    expect(report.sites[0]).toMatchObject({
      status: 'skipped-robots',
      discarded: true,
      techniques: [],
      vendors: [],
      findings: [],
      firstPartyFingerprinting: false,
    });
    expect(report.sites[1]).toMatchObject({ techniques: ['canvas'], vendors: [] });
    expect(report.summary).toMatchObject({
      sites: 2,
      completed: 1,
      sitesWithFingerprinting: 1,
      vendors: [],
    });
  });
});

// Review finding radar-r3-5.
it('says so when a same-site script host has no known CNAME', async () => {
  await writeSite(
    1,
    'shop.example',
    [
      canvas(1, 'https://cdn.shop.example/fp.js', 'https://shop.example/'),
      canvas(2, 'https://static.shop.example/fp.js', 'https://shop.example/'),
    ],
    [],
    { cnames: {}, cnamesUnchecked: 1, cnamesUncheckedHosts: ['cdn.shop.example'] },
  );
  await writeRun(undefined);
  const report = await buildReport(store);
  const scripts = report.sites[0]?.findings[0]?.scripts ?? [];
  expect(scripts.map((s) => [s.url, s.serving, s.cnameUnknown])).toEqual([
    ['https://cdn.shop.example/fp.js', 'first-party-subdomain', true],
    ['https://static.shop.example/fp.js', 'first-party-subdomain', undefined],
  ]);
  const markdown = renderMarkdown(report);
  expect(markdown).toContain(
    '`https://cdn.shop.example/fp.js:1:1`, same site, CNAME not known (the lookup ran out of time)',
  );
  expect(markdown).not.toContain('static.shop.example/fp.js:1:2`, same site, CNAME not known');
});

describe('evidence a page shaped against the report (radar-r3-1)', () => {
  it('reads document ids and script hosts named after object properties as data', async () => {
    // Batches the observer never sends: document ids and a script host named after properties
    // every object has. Stored files of older runs or put there by hand may hold them.
    const forged = (id: string, seq: number): PageEvent => ({
      ...canvas(seq, 'about:blank', 'about:blank', false),
      doc: { id, url: 'about:blank', top: false },
    });
    await writeSite(
      1,
      'evil.example',
      [
        forged('constructor', 1),
        forged('__proto__', 2),
        forged('toString', 3),
        canvas(4, 'http://constructor/x.js', 'https://evil.example/'),
      ],
      [],
    );
    await writeSite(2, 'good.example', [canvas(1, VENDOR_URL, 'https://good.example/')], []);
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    const [evil, good] = report.sites;
    expect(evil?.reportError).toBeUndefined();
    expect(evil?.findings[0]?.scripts.map((s) => [s.url, s.serving])).toEqual([
      ['about:blank', 'unknown-document'],
      ['http://constructor/x.js', 'third-party'],
    ]);
    expect(evil?.findings[0]?.scripts[1]?.cname).toBeUndefined();
    expect(good).toMatchObject({ techniques: ['canvas'], vendors: [{ id: 'vendor' }] });
  });

  it('reports a site whose evidence cannot be analysed as such, and every other site', async () => {
    await writeSite(1, 'one.example', [canvas(1, VENDOR_URL, 'https://one.example/')], []);
    await writeSite(2, 'broken.example', [], []);
    await writeSite(3, 'list.example', [canvas(1, VENDOR_URL, 'https://list.example/')], []);
    await writeSite(4, 'gone.example', [], []);
    const path = (rank: number, domain: string, file: string) =>
      store.path(store.sitePath(store.siteKey({ rank, domain }), file));
    await writeFile(path(2, 'broken.example', 'events.jsonl'), '{"seq":1,\n');
    await writeFile(path(3, 'list.example', 'scripts.json'), '{"url":"x"}');
    await writeFile(path(4, 'gone.example', 'site.json'), '{');
    await writeRun(undefined);
    const report = await buildReport(store);
    expect(report.sites.map((s) => [s.domain, s.reportError === undefined])).toEqual([
      ['one.example', true],
      ['broken.example', false],
      ['list.example', false],
    ]);
    expect(report.sites[0]).toMatchObject({ techniques: ['canvas'], vendors: [{ id: 'vendor' }] });
    expect(report.sites[1]).toMatchObject({
      status: 'ok',
      techniques: [],
      findings: [],
      reportError: expect.stringContaining('JSON'),
    });
    expect(report.sites[2]?.reportError).toBe('scripts.json is not a list');
    expect(report.unreadable).toEqual([
      {
        dir: `sites/${store.siteKey({ rank: 4, domain: 'gone.example' })}`,
        error: expect.any(String),
      },
    ]);
    expect(report.summary).toMatchObject({ sites: 3, completed: 1, reportErrors: 2 });
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain(
      'The evidence of 2 site(s) could not be analysed; they are listed below and not counted as visited.',
    );
    expect(markdown).toContain(
      '- 3. list.example: ok, its evidence could not be analysed (scripts.json is not a list)',
    );
    expect(markdown).toContain('| 2 | broken.example | ok (200), not analysed |');
    expect(markdown).toContain(
      'Visit records that could not be read: `sites/0000004-gone.example`',
    );
  });
});
