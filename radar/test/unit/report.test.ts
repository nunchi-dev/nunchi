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
import type { ScriptRecord } from '../../src/scripts.ts';
import { RunStore } from '../../src/store.ts';
import type { SiteRecord } from '../../src/visit.ts';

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
    doc: { id: `doc-${doc}`, url: doc, top: true },
  };
}

const canvas = (seq: number, script: string, doc: string) =>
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
    rank,
    domain,
    url: `https://${domain}/`,
    finalUrl: `https://${domain}/`,
    status: 'ok',
    httpStatus: 200,
    startedAt: '2026-12-02T00:00:00.000Z',
    durationMs: 1000,
    events: events.length,
    documents: 1,
    suppressed: {},
    blockedRequests: [],
    cnames: {},
    robots: { allowed: true, status: 404, reason: 'missing' },
    ...extra,
  };
  await store.writeJson(store.sitePath(key, 'site.json'), record);
  await store.writeJsonl(store.sitePath(key, 'events.jsonl'), events);
  await store.writeJson(store.sitePath(key, 'scripts.json'), scripts);
}

async function writeRun(blocklist: string | undefined): Promise<void> {
  const blocklists = [];
  if (blocklist !== undefined) {
    await store.writeText('inputs/blocklist-1-test.txt', blocklist);
    blocklists.push({ file: 'inputs/blocklist-1-test.txt', sha256: 'x' });
  }
  await store.writeJson('inputs/vendors.json', [
    { id: 'vendor', name: 'Vendor', hosts: ['vendor.test'], source: 'test' },
  ]);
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

  it('stores blobs once per content', async () => {
    const a = await store.putBlob(new TextEncoder().encode('same'));
    const b = await store.putBlob(new TextEncoder().encode('same'));
    expect(a).toBe(b);
    await writeFile(join(dir, 'x'), '');
    expect((await store.readBlob(a)).toString()).toBe('same');
  });
});
