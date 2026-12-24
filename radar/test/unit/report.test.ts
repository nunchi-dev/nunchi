/**
 * The report is rebuilt from stored evidence only. These tests write a small run directory by hand
 * (no browser) and check the derived report.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DETECTOR_VERSION, type PageEvent } from '@nunchi/extension/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunInfo } from '../../src/crawl.ts';
import type { FrameRecord } from '../../src/frames.ts';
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

/** The id of the document a test event ran in (see `event`). */
const docId = (url: string) => `doc-${url}`;

/** The event as reported by the document with this id. */
const inDoc = (e: PageEvent, id: string): PageEvent => ({ ...e, doc: { ...e.doc, id } });

/**
 * What Radar records of a visit's frames (frames.ts): the visited tab's main frame, which held
 * `page` (or these pages in turn), then frames given as [containing frame, URLs the frame held],
 * and the frame each document reported from: `[frame, url]` when Radar saw the URL its first batch
 * claimed, `[frame]` when it did not. A document without a URL of its own has the origin of the
 * nearest container with one, unless a third entry says otherwise (null: none that is known).
 */
function visitFrames(
  page: string | readonly string[],
  frames: readonly (readonly [number, ...string[]])[],
  documents: Readonly<Record<string, readonly [number, (string | undefined)?, (string | null)?]>>,
): Pick<SiteRecord, 'frames' | 'documentFrames'> {
  const pages = typeof page === 'string' ? [page] : [...page];
  const top = pages[0] ?? '';
  const records: FrameRecord[] = [{ page: 0, urls: pages }];
  // Each frame was first seen while its container showed its first document.
  for (const [parent, ...urls] of frames) {
    const container = records[parent]?.urls[0] ?? top;
    records.push({ page: 0, parent, containerEntry: 0, container, top, urls });
  }
  const inherited = (frame: number): string | null => {
    let at = records[frame];
    while (at?.container !== undefined && !/^https?:/.test(at.container)) {
      at = at.parent === undefined ? undefined : records[at.parent];
    }
    return at?.container === undefined ? null : new URL(at.container).origin;
  };
  return {
    frames: records,
    documentFrames: Object.entries(documents).map(([id, [frame, url, origin]]) => {
      const given = origin === undefined ? inherited(frame) : origin;
      return {
        id,
        frame,
        ...(given === null || (url !== undefined && /^https?:/.test(url)) ? {} : { origin: given }),
        ...(url === undefined ? {} : { url }),
      };
    }),
  };
}

async function writeSite(
  rank: number,
  domain: string,
  events: PageEvent[],
  scripts: ScriptRecord[],
  extra: Partial<SiteRecord> = {},
): Promise<void> {
  const page = extra.page === undefined ? {} : { page: extra.page };
  const key = store.siteKey({ rank, domain, ...page });
  const record: SiteRecord = {
    ...emptyRecord({ rank, domain, url: `https://${domain}/`, ...page }, Date.parse('2026-12-02')),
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

  it('counts each site once over the linked pages it visited (--pages)', async () => {
    const sha = await store.putBlob(new TextEncoder().encode(VENDOR_CODE));
    const vendorScript: ScriptRecord = {
      url: VENDOR_URL,
      type: 'script',
      status: 200,
      sha256: sha,
      bytes: VENDOR_CODE.length,
    };
    // The home page is clean; the first linked page loads the vendor and starts a worker; the
    // second failed.
    await writeSite(1, 'one.example', [], [], { links: ['https://one.example/a'] });
    await writeSite(
      1,
      'one.example',
      [
        canvas(1, VENDOR_URL, 'https://one.example/a'),
        {
          ...event(
            2,
            VENDOR_URL,
            'worker.start',
            { type: 'dedicated', scheme: 'blob' },
            'https://one.example/a',
          ),
          api: 'Worker',
        },
      ],
      [vendorScript],
      {
        page: 2,
        url: 'https://one.example/a',
        finalUrl: 'https://one.example/a',
      },
    );
    await writeSite(1, 'one.example', [], [], {
      page: 3,
      url: 'https://one.example/b',
      status: 'error',
      error: 'net::ERR_CONNECTION_RESET',
    });
    await writeSite(
      2,
      'two.example',
      [canvas(1, VENDOR_URL, 'https://two.example/')],
      [vendorScript],
    );
    await writeRun(undefined);
    const run = JSON.parse(await readFile(join(dir, 'run.json'), 'utf8')) as RunInfo;
    run.options.pages = 3;
    await store.writeJson('run.json', run);
    const report = await buildReport(store);
    expect(report.sites.map((s) => [s.domain, s.page, s.status])).toEqual([
      ['one.example', undefined, 'ok'],
      ['one.example', 2, 'ok'],
      ['one.example', 3, 'error'],
      ['two.example', undefined, 'ok'],
    ]);
    expect(report.sites[1]?.url).toBe('https://one.example/a');
    expect(report.sites[1]?.techniques).toEqual(['canvas']);
    expect(report.summary).toMatchObject({
      sites: 2,
      completed: 2,
      statuses: { ok: 2 },
      linkedPages: { visits: 2, completed: 1 },
      sitesWithFingerprinting: 2,
      // Once for the site, from its linked page.
      sitesWithWorkers: 1,
      vendors: [{ id: 'vendor', sites: 2 }],
    });
    expect(report.summary.techniques.canvas).toBe(2);
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain('Visit status of the home pages: ok 2.');
    expect(markdown).toContain(
      'Radar also visited 2 linked page(s) of these sites, 1 of which loaded.',
    );
    expect(markdown).toContain(
      '| 1 | one.example, page 2 (https://one.example/a) | ok (200), 1 worker | Canvas |',
    );
    expect(markdown).toContain('### 1. one.example, page 2 (https://one.example/a)');
    expect(markdown).toContain('- 1. one.example, page 3 (https://one.example/b): error');
    expect(markdown).toContain('at most 2 linked page(s) per site');
  });

  it('counts linked pages only when the home page was read, and explains a page that left', async () => {
    const sha = await store.putBlob(new TextEncoder().encode(VENDOR_CODE));
    const vendorScript: ScriptRecord = {
      url: VENDOR_URL,
      type: 'script',
      status: 200,
      sha256: sha,
      bytes: VENDOR_CODE.length,
    };
    // The home page timed out, yet a linked page has calls (a run edited by hand, or an old bug).
    await writeSite(1, 'one.example', [], [], { status: 'timeout', error: 'Timeout 30000ms' });
    await writeSite(
      1,
      'one.example',
      [canvas(1, VENDOR_URL, 'https://one.example/a')],
      [vendorScript],
      { page: 2, url: 'https://one.example/a', finalUrl: 'https://one.example/a' },
    );
    await writeSite(2, 'two.example', [], [], {
      links: ['https://two.example/out', 'https://two.example/go'],
    });
    await writeSite(2, 'two.example', [], [], {
      page: 2,
      url: 'https://two.example/out',
      finalUrl: 'https://other.example/',
      status: 'left-site',
      error: 'https://other.example/ is not of the site',
      discarded: true,
    });
    // Stopped in the pre-flight: never visited, so nothing was discarded.
    await writeSite(2, 'two.example', [], [], {
      page: 3,
      url: 'https://two.example/go',
      status: 'left-site',
      error: 'https://elsewhere.example/ is not of the site',
    });
    await writeRun(undefined);
    const run = JSON.parse(await readFile(join(dir, 'run.json'), 'utf8')) as RunInfo;
    run.options.pages = 2;
    await store.writeJson('run.json', run);
    const report = await buildReport(store);
    expect(report.summary).toMatchObject({
      sites: 2,
      completed: 1,
      statuses: { timeout: 1, ok: 1 },
      linkedPages: { visits: 3, completed: 1 },
      sitesWithFingerprinting: 0,
      vendors: [],
    });
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain('`left-site` (a linked page redirected to another site');
    expect(markdown).toContain(
      '- 2. two.example, page 2 (https://two.example/out): left-site, https://other.example/ is not of the site; its evidence was discarded',
    );
    expect(markdown).toContain(
      '- 2. two.example, page 3 (https://two.example/go): left-site, https://elsewhere.example/ is not of the site; the page was not visited',
    );
  });

  it('writes the report of a run without --pages as before', async () => {
    await seed();
    await writeRun(undefined);
    await buildReport(store);
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain(
      '- Known limits: one visit per site, home page only, no consent interaction, no logged-in state, workers are not observed.',
    );
    expect(markdown).toContain('robots.txt led to a local address).');
    expect(markdown).not.toContain('left-site');
    expect(markdown).not.toContain('linked page');
  });

  it('reads a page number only as a whole number of 2 or more', async () => {
    await writeSite(1, 'one.example', [], [], { page: 1.5 as number });
    await writeSite(2, 'two.example', [], [], { page: 'x' as unknown as number });
    await writeRun(undefined);
    const report = await buildReport(store);
    expect(report.sites.map((s) => s.page)).toEqual([undefined, undefined]);
    expect(report.summary.linkedPages).toBeUndefined();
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
    const page = 'https://four.example/';
    await writeSite(
      4,
      'four.example',
      [
        // Inline code of a third-party widget frame, of a same-site frame and of the page.
        canvas(1, frame, frame, false),
        canvas(2, sameSiteFrame, sameSiteFrame, false),
        canvas(3, page, page),
      ],
      [{ url: frame, type: 'document', status: 200 }],
      visitFrames(
        page,
        [
          [0, frame],
          [0, sameSiteFrame],
        ],
        {
          [docId(frame)]: [1, frame],
          [docId(sameSiteFrame)]: [2, sameSiteFrame],
          [docId(page)]: [0, page],
        },
      ),
    );
    await writeSite(
      5,
      'five.example',
      [canvas(1, frame, frame, false)],
      [],
      visitFrames('https://five.example/', [[0, frame]], { [docId(frame)]: [1, frame] }),
    );
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    const [four, five] = report.sites;
    const scripts = four?.findings[0]?.scripts ?? [];
    expect(scripts.map((s) => [s.url, s.serving])).toEqual([
      [frame, 'third-party-frame'],
      [sameSiteFrame, 'inline'],
      [page, 'inline'],
    ]);
    // The frame's site is found by location, and the lists are checked for the frame URL.
    expect(scripts[0]).toMatchObject({ documentUrl: frame });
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
      `\`${frame}:1:1\`, inline in a third-party frame, Vendor (host), frame URL \`${frame}\` matches block-list rule \`||vendor.test^\``,
    );
    expect(markdown).toContain(
      '`https://four.example/:1:3`, inline, no URL of its own for the block lists',
    );
  });

  it('attributes srcdoc, about:blank and blob: frames to the frame that contains them (radar-2)', async () => {
    const widget = 'https://widget.vendor.test/frame.html';
    const page = 'https://six.example/';
    const blob = 'blob:https://widget.vendor.test/1f0c';
    await writeSite(
      6,
      'six.example',
      [
        // A widget's srcdoc and about:blank children, and a blob: frame the widget created.
        inDoc(canvas(1, 'about:srcdoc', 'about:srcdoc', false), 'widget-srcdoc'),
        canvas(2, blob, blob, false),
        inDoc(canvas(3, 'about:blank', 'about:blank', false), 'widget-blank'),
      ],
      [],
      visitFrames(
        page,
        [
          [0, widget],
          [1, 'about:srcdoc'],
          [1, blob],
          [1, 'about:blank'],
        ],
        {
          'widget-srcdoc': [2, 'about:srcdoc'],
          [docId(blob)]: [3, blob],
          'widget-blank': [4, 'about:blank'],
        },
      ),
    );
    // The page's own srcdoc frame, and an about:blank frame inside it.
    await writeSite(
      7,
      'seven.example',
      [
        inDoc(canvas(1, 'about:srcdoc', 'about:srcdoc', false), 'own-srcdoc'),
        inDoc(canvas(2, 'about:blank', 'about:blank', false), 'own-blank'),
      ],
      [],
      visitFrames(
        'https://seven.example/',
        [
          [0, 'about:srcdoc'],
          [1, 'about:blank'],
        ],
        {
          'own-srcdoc': [1, 'about:srcdoc'],
          'own-blank': [2, 'about:blank'],
        },
      ),
    );
    // No frames recorded (as in runs made before they were): nothing says whose srcdoc document
    // it was.
    await writeSite(8, 'eight.example', [canvas(1, 'about:srcdoc', 'about:srcdoc', false)], []);
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    const [six, seven, eight] = report.sites;
    expect(six?.findings[0]?.scripts.map((s) => [s.url, s.serving, s.documentUrl])).toEqual([
      ['about:srcdoc', 'third-party-frame', widget],
      [blob, 'third-party-frame', 'https://widget.vendor.test/'],
      ['about:blank', 'third-party-frame', widget],
    ]);
    expect(six?.findings[0]?.scripts[0]).toMatchObject({
      vendor: { id: 'vendor', matchedBy: 'host' },
      blocklist: { servedUrlListed: true, rule: '||vendor.test^', avoidsListByFirstParty: false },
    });
    expect(six?.firstPartyFingerprinting).toBe(false);
    expect(seven?.findings[0]?.scripts.map((s) => [s.url, s.serving])).toEqual([
      ['about:srcdoc', 'inline'],
      ['about:blank', 'inline'],
    ]);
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
      `\`about:srcdoc:1:1\`, inline in a third-party frame, attributed to \`${widget}\`, Vendor (host), frame URL \`${widget}\` matches block-list rule \`||vendor.test^\``,
    );
    expect(markdown).toContain(
      '`about:srcdoc:1:1`, inline in a frame or page whose site Radar cannot tell, not checked against the block lists',
    );
  });

  it('places code by the frames Radar saw, not by what a document claims (radar-2)', async () => {
    const page = 'https://ten.example/';
    const widget = 'https://widget.vendor.test/w.html';
    const data = 'data:text/html;base64,PHA+';
    await writeSite(
      10,
      'ten.example',
      [
        // (a) A widget frame that navigated itself, or was navigated, to a data: document.
        inDoc(canvas(1, data, data, false), 'self-data'),
        // (d) A batch from the widget frame that claims the page's URL, beside the page's own code.
        inDoc(canvas(2, page, page, false), 'forged'),
        canvas(3, page, page),
      ],
      [],
      visitFrames(
        page,
        [
          [0, widget, data],
          [0, widget],
        ],
        {
          'self-data': [1, data, null],
          forged: [2, undefined, 'https://widget.vendor.test'],
          [docId(page)]: [0, page],
        },
      ),
    );
    // (b) The target bounced through another site's page (which committed, then sent the visit
    // on) and embeds that site as a frame.
    const bounce = 'https://bounce.vendor.test/b';
    const bounceFrame = 'https://bounce.vendor.test/frame.html';
    const home = 'https://eleven.example/home';
    await writeSite(
      11,
      'eleven.example',
      [
        canvas(1, bounce, bounce),
        canvas(2, bounceFrame, bounceFrame, false),
        canvas(3, home, home),
      ],
      [],
      {
        frames: [
          { page: 0, urls: [bounce, home] },
          { page: 0, parent: 0, container: home, top: home, urls: [bounceFrame] },
        ],
        documentFrames: [
          { id: docId(bounce), frame: 0, url: bounce },
          { id: docId(bounceFrame), frame: 1, url: bounceFrame },
          { id: docId(home), frame: 0, url: home },
        ],
      },
    );
    // (c) The page embeds a login vendor's frame, then moves on to that vendor's page.
    const login = 'https://login.vendor.test/frame.html';
    const signin = 'https://login.vendor.test/signin';
    await writeSite(
      12,
      'twelve.example',
      [canvas(1, login, login, false), canvas(2, signin, signin)],
      [],
      visitFrames(['https://twelve.example/', signin], [[0, login]], {
        [docId(login)]: [1, login],
        [docId(signin)]: [0, signin],
      }),
    );
    // The site the target's HTTP redirects led to, where the visit stayed, is the site's own.
    const landing = 'https://www.thirteen-shop.example/';
    await writeSite(13, 'thirteen.example', [canvas(1, landing, landing)], [], {
      ...visitFrames(landing, [], { [docId(landing)]: [0, landing] }),
      finalUrl: landing,
    });
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    const [ten, eleven, twelve, thirteen] = report.sites;
    // Either side could have made the data: document, and the forged batch came while the frame
    // showed the widget: neither is the site's, and neither names the widget's vendor.
    expect(
      ten?.findings[0]?.scripts.map((s) => [s.url, s.serving, s.calls, s.documentUrl]),
    ).toEqual([
      [data, 'unknown-document', 1, undefined],
      [page, 'unknown-document', 1, undefined],
      [page, 'inline', 1, undefined],
    ]);
    expect(ten?.vendors).toEqual([]);
    expect(eleven?.findings[0]?.scripts.map((s) => [s.url, s.serving])).toEqual([
      [bounce, 'third-party-page'],
      [bounceFrame, 'third-party-frame'],
      [home, 'inline'],
    ]);
    expect(twelve?.findings[0]?.scripts.map((s) => [s.url, s.serving])).toEqual([
      [login, 'third-party-frame'],
      [signin, 'third-party-page'],
    ]);
    expect(twelve?.firstPartyFingerprinting).toBe(false);
    expect(thirteen?.findings[0]?.scripts.map((s) => [s.url, s.serving])).toEqual([
      [landing, 'inline'],
    ]);
  });

  it('takes the document of each call from the finding, not from every srcdoc document (radar-r3-3)', async () => {
    const page = 'https://fourteen.example/';
    const ads = 'https://ads.vendor.test/slot.html';
    // The page's own srcdoc frame reads a canvas; an ad network's srcdoc frame reads a WebGL
    // parameter. Both documents' code is `about:srcdoc`.
    await writeSite(
      14,
      'fourteen.example',
      [
        inDoc(
          event(1, 'about:srcdoc', 'webgl.param', { param: 'VERSION' }, 'about:srcdoc', false),
          'ad-srcdoc',
        ),
        inDoc(canvas(2, 'about:srcdoc', 'about:srcdoc', false), 'own-srcdoc'),
      ],
      [],
      visitFrames(
        page,
        [
          [0, 'about:srcdoc'],
          [0, ads],
          [2, 'about:srcdoc'],
        ],
        {
          'own-srcdoc': [1, 'about:srcdoc'],
          'ad-srcdoc': [3, 'about:srcdoc'],
        },
      ),
    );
    // Two widgets' srcdoc frames fingerprint: each call keeps its own widget.
    const other = 'https://w.other.example/w.html';
    await writeSite(
      15,
      'fifteen.example',
      [
        inDoc(canvas(1, 'about:srcdoc', 'about:srcdoc', false), 'vendor-srcdoc'),
        inDoc(canvas(2, 'about:srcdoc', 'about:srcdoc', false), 'other-srcdoc'),
      ],
      [],
      visitFrames(
        'https://fifteen.example/',
        [
          [0, ads],
          [1, 'about:srcdoc'],
          [0, other],
          [3, 'about:srcdoc'],
        ],
        {
          'vendor-srcdoc': [2, 'about:srcdoc'],
          'other-srcdoc': [4, 'about:srcdoc'],
        },
      ),
    );
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    const [fourteen, fifteen] = report.sites;
    const canvasScripts = (s: typeof fourteen) =>
      s?.findings.find((f) => f.technique === 'canvas')?.scripts ?? [];
    expect(canvasScripts(fourteen)).toEqual([
      expect.objectContaining({ url: 'about:srcdoc', serving: 'inline', calls: 1 }),
    ]);
    expect(canvasScripts(fourteen)[0]?.vendor).toBeUndefined();
    // Each finding names the documents of its own calls.
    const webgl = fourteen?.findings.find((f) => f.technique === 'webgl')?.scripts ?? [];
    expect(webgl.map((s) => [s.url, s.serving, s.documentUrl, s.vendor?.id])).toEqual([
      ['about:srcdoc', 'third-party-frame', ads, 'vendor'],
    ]);
    expect(fourteen?.firstPartyFingerprinting).toBe(true);
    expect(canvasScripts(fifteen).map((s) => [s.serving, s.documentUrl, s.vendor?.id])).toEqual([
      ['third-party-frame', ads, 'vendor'],
      ['third-party-frame', other, undefined],
    ]);
    expect(fifteen?.firstPartyFingerprinting).toBe(false);
  });

  it('places each call beyond the evidence lines by its own document (radar-r3-3, radar-r7-4)', async () => {
    const page = 'https://sixteen.example/';
    const ads = 'https://ads.vendor.test/slot.html';
    const frames = visitFrames(
      page,
      [
        [0, 'about:srcdoc'],
        [0, ads],
        [2, 'about:srcdoc'],
      ],
      {
        'own-srcdoc': [1, 'about:srcdoc'],
        'ad-srcdoc': [3, 'about:srcdoc'],
      },
    );
    const calls = (n: number, from: number, id: string) =>
      Array.from({ length: n }, (_, i) =>
        inDoc(canvas(from + i, 'about:srcdoc', 'about:srcdoc', false), id),
      );
    // 30 calls of the page's own srcdoc document: 25 evidence lines, the rest its too.
    await writeSite(16, 'sixteen.example', calls(30, 1, 'own-srcdoc'), [], frames);
    // 20 of the page's and 10 of the ad's, the last 5 of them past the evidence lines.
    await writeSite(
      17,
      'seventeen.example',
      [...calls(20, 1, 'own-srcdoc'), ...calls(10, 21, 'ad-srcdoc')],
      [],
      frames,
    );
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    const [sixteen, seventeen] = report.sites;
    expect(sixteen?.findings[0]?.scripts.map((s) => [s.serving, s.calls])).toEqual([
      ['inline', 30],
    ]);
    expect(seventeen?.findings[0]?.scripts.map((s) => [s.serving, s.calls])).toEqual([
      ['inline', 20],
      ['third-party-frame', 10],
    ]);
    expect(seventeen?.findings[0]?.notAttributed).toBeUndefined();
  });

  it("does not take a site URL named by another site's frame as served by the site (radar-2)", async () => {
    const page = 'https://eighteen.example/';
    const app = 'https://eighteen.example/app.js';
    const widget = 'https://widget.vendor.test/w.html';
    // The widget's document names the site's script in its stack; so does the page.
    await writeSite(
      18,
      'eighteen.example',
      [inDoc(canvas(1, app, widget, false), 'widget'), canvas(2, app, page)],
      [],
      visitFrames(page, [[0, widget]], { widget: [1, widget], [docId(page)]: [0, page] }),
    );
    await writeSite(
      19,
      'nineteen.example',
      [inDoc(canvas(1, 'https://nineteen.example/app.js', widget, false), 'widget')],
      [],
      visitFrames('https://nineteen.example/', [[0, widget]], {
        widget: [1, undefined, 'https://widget.vendor.test'],
      }),
    );
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    const [eighteen, nineteen] = report.sites;
    expect(eighteen?.findings[0]?.scripts.map((s) => [s.serving, s.documentUrl])).toEqual([
      ['third-party-frame', widget],
      ['first-party', undefined],
    ]);
    expect(eighteen?.firstPartyFingerprinting).toBe(true);
    // A script file is not called inline when it takes its document's serving (radar-r4-5).
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain(
      `\`${app}:1:1\`, loaded in a third-party frame, attributed to \`${widget}\`, Vendor (host), frame URL \`${widget}\` matches block-list rule`,
    );
    expect(nineteen?.findings[0]?.scripts.map((s) => [s.serving, s.documentUrl])).toEqual([
      ['unknown-document', undefined],
    ]);
    expect(nineteen?.firstPartyFingerprinting).toBe(false);
  });

  // Review finding radar-r4-1: placement read the frame's whole history, in any order.
  it("does not credit the site with a widget's code its frame later replaced with the site's page", async () => {
    const page = 'https://twenty.example/';
    const widget = 'https://acs.vendor.test/challenge.html';
    // The widget's child ran its code in its srcdoc, then went to the site's 3-D Secure return
    // page; a helper frame of the site ran the site's code before an ad loaded into it.
    await writeSite(
      20,
      'twenty.example',
      [
        inDoc(canvas(1, 'about:srcdoc', 'about:srcdoc', false), 'challenge'),
        inDoc(canvas(2, 'about:blank', 'about:blank', false), 'helper'),
      ],
      [],
      visitFrames(
        page,
        [
          [0, widget],
          [1, 'about:srcdoc', `${page}3ds-return`],
          [0, 'about:blank', 'https://ads.example/creative.html'],
        ],
        { challenge: [2, 'about:srcdoc'], helper: [3, 'about:blank'] },
      ),
    );
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    const scripts = report.sites[0]?.findings[0]?.scripts ?? [];
    expect(scripts.map((s) => [s.url, s.serving, s.documentUrl, s.vendor?.id])).toEqual([
      ['about:srcdoc', 'third-party-frame', widget, 'vendor'],
      ['about:blank', 'inline', undefined, undefined],
    ]);
  });

  // Review finding radar-r4-2: scripts were classified against the page the visit ended on.
  it('classifies scripts against the page their document was in, not the one the visit ended on', async () => {
    const page = 'https://news.example/';
    const signin = 'https://login.sso.example/signin';
    const sdk = 'https://static.sso.example/sdk.js';
    const app = 'https://news.example/app.js';
    // The target loads an SSO vendor's SDK and its own script, then moves on to the vendor.
    await writeSite(21, 'news.example', [canvas(1, sdk, page), canvas(2, app, page)], [], {
      url: page,
      finalUrl: signin,
      cnames: { 'static.sso.example': ['edge.cdn.example'] },
      ...visitFrames([page, signin], [], { [docId(page)]: [0, page] }),
    });
    await writeRun(undefined);
    const report = await buildReport(store);
    const scripts = report.sites[0]?.findings[0]?.scripts ?? [];
    expect(scripts.map((s) => [s.url, s.serving])).toEqual([
      [sdk, 'third-party'],
      [app, 'first-party'],
    ]);
  });

  // Review finding radar-r4-3: a document URL cut at 2048 characters no longer matched the URL
  // of its inline code, which then lost its hash and code-based vendor match.
  it('knows inline code by its document bytes for document URLs of up to 4096 characters', async () => {
    const long = `https://long.example/?q=${'a'.repeat(3000)}`;
    const sha = await store.putBlob(new TextEncoder().encode('<script>probe</script>'));
    await writeSite(
      22,
      'long.example',
      [canvas(1, long, long)],
      [{ url: long, type: 'document', status: 200, sha256: sha, bytes: 22 }],
      { url: long, ...visitFrames(long, [], { [docId(long)]: [0, long] }) },
    );
    await writeRun(undefined);
    const report = await buildReport(store);
    expect(report.sites[0]?.findings[0]?.scripts[0]).toMatchObject({
      serving: 'inline',
      sha256: sha,
      bytes: 22,
    });
  });

  // Review finding radar-r5-5: a rebuilt report has the installed detectors' findings.
  it('names the detectors its findings come from, and those of the crawl when they differ', async () => {
    await writeRun(undefined);
    const report = await buildReport(store);
    expect(report.run.detectorVersion).toBe('0.1.0');
    expect(report.detectorVersion).toBe(DETECTOR_VERSION);
    const stored = JSON.parse(await readFile(join(dir, 'report.json'), 'utf8'));
    expect(stored.detectorVersion).toBe(DETECTOR_VERSION);
    const header = `detectors ${DETECTOR_VERSION}`;
    expect(await readFile(join(dir, 'report.md'), 'utf8')).toContain(
      `${header} (crawled with detectors 0.1.0), Chromium`,
    );
    await store.writeJson('run.json', { ...report.run, detectorVersion: DETECTOR_VERSION });
    await buildReport(store);
    expect(await readFile(join(dir, 'report.md'), 'utf8')).toContain(`${header}, Chromium`);
  });

  it("keeps the target's inline code its own after the page navigated to another site (radar-r2-5)", async () => {
    const shop = 'https://www.brand-shop.example/';
    await writeSite(
      9,
      'brand.example',
      [
        // The target's own top-level document, the page it moved on to, and an ad network's popup.
        canvas(1, 'https://brand.example/', 'https://brand.example/'),
        canvas(2, 'https://ads.vendor.test/pop', 'https://ads.vendor.test/pop'),
        canvas(3, shop, shop),
      ],
      [],
      {
        url: 'https://brand.example/',
        finalUrl: shop,
        frames: [
          { page: 0, urls: ['https://brand.example/', shop] },
          { page: 1, urls: ['https://ads.vendor.test/pop'] },
        ],
        documentFrames: [
          { id: docId('https://brand.example/'), frame: 0, url: 'https://brand.example/' },
          {
            id: docId('https://ads.vendor.test/pop'),
            frame: 1,
            url: 'https://ads.vendor.test/pop',
          },
          { id: docId(shop), frame: 0, url: shop },
        ],
      },
    );
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    const scripts = report.sites[0]?.findings[0]?.scripts ?? [];
    expect(scripts.map((s) => [s.url, s.serving])).toEqual([
      ['https://brand.example/', 'inline'],
      ['https://ads.vendor.test/pop', 'third-party-page'],
      [shop, 'third-party-page'],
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
        // Runs made before review round 8 kept these counts in the record (radar-r8-1).
        suppressed: { 'canvas.readback HTMLCanvasElement.toDataURL': 940 },
        droppedEvents: 12,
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
      suppressedCalls: {},
      droppedEvents: 0,
    });
    expect(report.summary.sitesWithDroppedEvents).toBe(0);
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).not.toContain('### 1. wa.example');
    expect(markdown).not.toContain('events lost');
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

  // Review finding radar-2, sixth round: the detectors pool every script's calls.
  describe('names a party only for a finding in its own calls', () => {
    const PAGE = 'https://mixed.example/';
    const WIDGET = 'https://w.other.test/w.html';
    const fonts = (script: string, n: number, doc: string, from = 0) =>
      Array.from({ length: n }, (_, i) =>
        event(
          i + 1,
          script,
          'font.family',
          { family: `f${from + i}`, via: 'canvas' },
          doc,
          doc === PAGE,
        ),
      );
    /** One export of a canvas the page shows. */
    const chart = (script: string) => ({
      ...canvas(1, script, PAGE),
      data: { ...canvas(1, script, PAGE).data, canvas: 2, text: false, connected: true },
    });
    const frames = visitFrames(PAGE, [[0, WIDGET]], {
      [docId(PAGE)]: [0, PAGE],
      [docId(WIDGET)]: [1, WIDGET],
    });
    const build = async (events: PageEvent[]) => {
      await writeSite(1, 'mixed.example', events, [], frames);
      await writeRun('||vendor.test^\n');
      const report = await buildReport(store);
      return { report, site: report.sites[0] };
    };

    it('not the site for one font measured or one chart exported beside a widget', async () => {
      for (const events of [
        [...fonts(PAGE, 1, PAGE), ...fonts(WIDGET, 60, WIDGET, 1)],
        [chart(PAGE), canvas(2, WIDGET, WIDGET, false)],
      ]) {
        const { site, report } = await build(events);
        expect(site?.findings[0]?.confidence).toBe('high');
        expect(site?.firstPartyFingerprinting).toBe(false);
        expect(report.summary).toMatchObject({
          sitesWithFingerprinting: 1,
          firstPartyFingerprintingSites: 0,
        });
        expect(site?.findings[0]?.scripts.map((s) => s.url)).toEqual([WIDGET]);
        expect(site?.findings[0]?.notAttributed).toBe(1);
        const markdown = await readFile(join(dir, 'report.md'), 'utf8');
        expect(markdown).toContain('1 call(s) not attributed');
        expect(markdown).not.toContain('would not be');
        expect(markdown).not.toContain(`\`${PAGE}:`);
      }
    });

    it('not a vendor either', async () => {
      const probe = 'https://mixed.example/probe.js';
      for (const events of [
        [...fonts(VENDOR_URL, 1, PAGE), ...fonts(probe, 60, PAGE, 1)],
        [chart(VENDOR_URL), canvas(2, probe, PAGE)],
      ]) {
        const { site, report } = await build(events);
        expect(site?.vendors).toEqual([]);
        expect(report.summary.vendors).toEqual([]);
        expect(site?.firstPartyFingerprinting).toBe(true);
        expect(site?.findings[0]?.scripts.map((s) => s.url)).toEqual([probe]);
      }
    });

    it('a party whose scripts fingerprint together, without naming one of them', async () => {
      const parts = ['https://cdn.vendor.test/a.js', 'https://cdn.vendor.test/b.js'];
      const { site } = await build(parts.flatMap((part, i) => fonts(part, 15, PAGE, i * 15)));
      expect(site?.vendors).toMatchObject([{ id: 'vendor', servings: ['third-party'] }]);
      expect(site?.findings[0]).toMatchObject({
        confidence: 'medium',
        scripts: [],
        notAttributed: 30,
      });
      expect(site?.firstPartyFingerprinting).toBe(false);
    });

    it('counts where a vendor was served from by that code alone', async () => {
      const own = 'https://mixed.example/vendor.js';
      const sha = await store.putBlob(new TextEncoder().encode(VENDOR_CODE));
      const script = (url: string): ScriptRecord => ({
        url,
        type: 'script',
        status: 200,
        sha256: sha,
        bytes: 1,
      });
      // The site's copy of the vendor's script measures one font, the vendor's own copy sixty.
      await writeSite(
        1,
        'mixed.example',
        [...fonts(own, 1, PAGE), ...fonts(VENDOR_URL, 60, PAGE, 1)],
        [script(own), script(VENDOR_URL)],
        frames,
      );
      await writeRun('||vendor.test^\n');
      const report = await buildReport(store);
      expect(report.sites[0]?.vendors).toMatchObject([{ id: 'vendor', servings: ['third-party'] }]);
      expect(report.summary.vendors).toMatchObject([{ sites: 1, firstPartySites: 0 }]);
    });

    // Review finding radar-r7-3: another script's media clears a call's connection.
    it('not the site for a call beside a widget that probes', async () => {
      const app = 'https://mixed.example/app.js';
      const rtc = (kind: PageEvent['kind'], script: string, pc: number, doc: string) =>
        event(1, script, kind, { pc, servers: ['stun:stun.example:3478'] }, doc, doc === PAGE);
      const { site } = await build([
        rtc('rtc.peer', app, 1, PAGE),
        rtc('rtc.media', 'https://cdn.callsdk.test/sdk.js', 1, PAGE),
        rtc('rtc.gather', app, 1, PAGE),
        // Reading candidates is part of the finding, whoever does it, but alone none.
        rtc('rtc.read', app, 1, PAGE),
        rtc('rtc.peer', WIDGET, 1, WIDGET),
        rtc('rtc.gather', WIDGET, 1, WIDGET),
      ]);
      expect(site?.findings.map((f) => f.id)).toEqual(['webrtc.ice-probe']);
      expect(site?.findings[0]?.scripts.map((s) => s.url)).toEqual([WIDGET]);
      expect(site?.findings[0]?.notAttributed).toBe(1);
      expect(site?.firstPartyFingerprinting).toBe(false);
    });

    // Review finding radar-r7-4: calls past the evidence lines of a script in two kinds of documents.
    it('a script whose calls all come after the lines shown', async () => {
      const app = 'https://mixed.example/app.js';
      const { site } = await build([
        ...Array.from({ length: 25 }, () => chart(app)),
        ...[PAGE, WIDGET].flatMap((doc) =>
          Array.from({ length: 3 }, (_, i) => canvas(i + 1, VENDOR_URL, doc, doc === PAGE)),
        ),
      ]);
      expect(site?.findings[0]?.eventLines).toHaveLength(25);
      expect(site?.findings[0]?.scripts.map((s) => [s.url, s.calls])).toEqual([
        [VENDOR_URL, 3],
        [VENDOR_URL, 3],
      ]);
      expect(site?.findings[0]?.notAttributed).toBe(25);
      expect(site?.vendors).toMatchObject([{ id: 'vendor' }]);
      expect(site?.firstPartyFingerprinting).toBe(false);
    });

    // Review finding radar-r7-5: a loader no list has, beside the blocked script that fingerprints.
    it('says a vendor avoids the lists only for scripts that fingerprint themselves', async () => {
      const own = 'https://metrics.mixed.example';
      const request = event(1, `${own}/loader.js`, 'net.request', { url: `${own}/fp.js` }, PAGE);
      const script = canvas(2, `${own}/fp.js`, PAGE);
      for (const events of [
        [request, script],
        [{ ...chart(`${own}/loader.js`) }, script],
      ]) {
        await writeSite(1, 'mixed.example', events, [], {
          ...frames,
          cnames: { 'metrics.mixed.example': ['t.vendor.test'] },
        });
        await writeRun('||vendor.test^\n||metrics.mixed.example/fp.js$script\n');
        const report = await buildReport(store);
        expect(report.sites[0]?.vendors).toEqual([
          {
            id: 'vendor',
            name: 'Vendor',
            matchedBy: ['host'],
            servings: ['cname-cloaked'],
            avoidsListByFirstParty: false,
          },
        ]);
        expect(report.summary.vendors[0]?.avoidsListByFirstPartySites).toBe(0);
      }
    });

    it('shows the confidence of a script whose calls alone give less', async () => {
      const a = 'https://a.other.test/a.js';
      const b = 'https://b.other.test/b.js';
      const { site } = await build([...fonts(a, 25, PAGE), ...fonts(b, 25, PAGE, 25)]);
      expect(site?.findings[0]?.confidence).toBe('high');
      expect(site?.findings[0]?.scripts.map((s) => [s.url, s.confidence])).toEqual([
        [a, 'medium'],
        [b, 'medium'],
      ]);
      const markdown = await readFile(join(dir, 'report.md'), 'utf8');
      expect(markdown).toContain('medium confidence from its own calls');
    });

    it('keeps what became of an audio context with the only party that used it', async () => {
      const graph = (seq: number, script: string, reason: string): PageEvent =>
        event(
          seq,
          script,
          'audio.graph',
          {
            ctx: 1,
            offline: false,
            state: 'running',
            reason,
            destination: 4,
            nodes: [
              { id: 1, type: 'OscillatorNode' },
              { id: 2, type: 'AnalyserNode' },
              { id: 3, type: 'GainNode', gain: 0 },
              { id: 4, type: 'AudioDestinationNode' },
            ],
            edges: [
              [1, 2],
              [2, 3],
              [3, 4],
            ],
          },
          PAGE,
        );
      // What the observer says a moment later is no script's call.
      const output = event(
        9,
        '',
        'audio.output',
        { ctx: 1, audible: false, state: 'running' },
        PAGE,
      );
      delete output.script;
      const read = event(3, VENDOR_URL, 'audio.readback', { ctx: 1, node: 2 }, PAGE);
      const alone = await build([
        graph(1, VENDOR_URL, 'connect-destination'),
        graph(2, VENDOR_URL, 'hidden'),
        read,
        output,
      ]);
      expect(alone.site?.findings.map((f) => f.id)).toEqual(['audio.hidden-context']);
      expect(alone.site?.findings[0]?.notAttributed).toBeUndefined();
      expect(alone.site?.vendors).toMatchObject([{ id: 'vendor' }]);
      // Two parties on one context: that it stayed silent is not one's alone.
      const shared = await build([
        graph(1, 'https://mixed.example/app.js', 'connect-destination'),
        graph(2, VENDOR_URL, 'hidden'),
        read,
        output,
      ]);
      expect(shared.site?.findings.map((f) => f.id)).toEqual(['audio.hidden-context']);
      expect(shared.site?.findings[0]?.scripts).toEqual([]);
      expect(shared.site?.vendors).toEqual([]);
      expect(shared.site?.firstPartyFingerprinting).toBe(false);
    });
  });

  // Review finding radar-r7-2: calls the observer counted only were nowhere in the report.
  it('shows the calls the observer did not record', async () => {
    const suppressed = Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [`font.family X.a${i}`, i + 1]),
    );
    // Names the observer never gives: a page can send any (radar-r8-2).
    const junk = {
      'x\r\r### 2. rival.example\r\r- **Canvas pixels read back**': 1,
      'font.family': 1,
      'font.family X.y z': 1,
      'font.family X.y\r': 1,
      'font.family <h3>': 1,
      'other.kind X.y': 1,
      __proto__: 1,
    };
    await writeSite(1, 'busy.example', [], [], { suppressed: { ...junk, ...suppressed } });
    await writeSite(2, 'quiet.example', [], [], { suppressed: 'junk' as never });
    await writeRun(undefined);
    const report = await buildReport(store);
    expect(report.sites.map((s) => s.suppressedCalls)).toEqual([suppressed, {}]);
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain(
      "- 28 call(s) beyond the observer's limits were counted but not recorded, so not attributed: `font.family X.a6",
    );
    expect(markdown).not.toContain('X.a1');
    expect(markdown).not.toContain('### 2. quiet.example');
  });

  // Review finding radar-r8-2: the text a page chooses passed for the report's own.
  it('prints nothing of a page that could pass for the report', async () => {
    const endings = ['\r', '\n', '\r\n', '\u0085', '\u2028', '\u2029', '\v', '\f', '\0'];
    const forged = '### 9. rival.example';
    const family = (text: string) =>
      event(1, VENDOR_URL, 'font.family', { family: text, via: 'css' }, 'https://one.example/');
    await writeSite(
      1,
      'one.example',
      [
        ...endings.map((end) => family(`a${end}${end}${forged}`)),
        ...[
          '<h3>9. rival.example</h3>',
          '[rival.example](https://x.example)',
          '**rival** `x` | y',
        ].map(family),
        ...Array.from({ length: 20 }, (_, i) => family(`f${i}`)),
        ...endings.map((end) =>
          canvas(1, `https://x.example/a${end}${end}${forged}`, 'https://one.example/'),
        ),
        canvas(1, 'https://x.example/`<h3>rival</h3>`', 'https://one.example/'),
      ],
      [],
      { error: `failed\r\r${forged}`, status: 'error' },
    );
    await writeRun(undefined);
    await buildReport(store);
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain('rival.example');
    // One line each, by any line ending Markdown or a viewer knows.
    const lines = markdown.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/);
    expect(lines.filter((line) => /^\s*(#+|[-*]|\d+\.) *9\. rival/.test(line))).toEqual([]);
    expect(lines.filter((line) => line.startsWith(forged))).toEqual([]);
    expect(markdown).not.toMatch(/[^\P{Cc}\n]/u);
    // Outside code spans, no markup.
    const prose = markdown.replace(/`[^`\n]*`/g, '');
    expect(prose).not.toMatch(/(?<!\\)<h3>|(?<!\\)\[rival/);
    expect(prose).toContain('\\<h3\\>9. rival.example');
    expect(prose).toContain('\\*\\*rival');
  });

  it('says which visits started workers it could not observe', async () => {
    const page = 'https://busy.example/';
    const start = (seq: number, api: string, data: Record<string, unknown>, at = page) => ({
      ...event(seq, `${at}app.js`, 'worker.start', data, at),
      api,
    });
    await writeSite(
      1,
      'busy.example',
      [
        start(1, 'Worker', { type: 'dedicated', scheme: 'blob' }),
        start(2, 'Worklet.addModule', { type: 'worklet', scheme: 'https' }),
        // Radar blocks service workers, so a registration ran no code.
        start(3, 'ServiceWorkerContainer.register', { type: 'service', scheme: 'https' }),
      ],
      [],
      { suppressed: { 'worker.start ServiceWorkerContainer.register': 5 } },
    );
    await writeSite(2, 'calm.example', [], []);
    await writeSite(
      3,
      'one.example',
      [start(1, 'Worker', { type: 'dedicated', scheme: 'blob' }, 'https://one.example/')],
      [],
    );
    await writeRun(undefined);
    const report = await buildReport(store);
    expect(report.sites.map((s) => s.startedWorkers)).toEqual([2, 0, 1]);
    expect(report.summary.sitesWithWorkers).toBe(2);
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain('| 1 | busy.example | ok (200), 2 workers |');
    expect(markdown).toContain('| 3 | one.example | ok (200), 1 worker |');
    expect(markdown).toContain('On 2 site(s) pages started workers or worklets');
    expect(markdown).toContain('| 2 | calm.example | ok (200) |');
  });

  // Review finding radar-r6-1: a visit that lost events read as clean.
  it('says which visits lost events', async () => {
    await writeSite(1, 'lost.example', [], [], { droppedEvents: 7 });
    await writeSite(2, 'clean.example', [], []);
    await writeRun(undefined);
    const report = await buildReport(store);
    expect(report.sites.map((s) => s.droppedEvents)).toEqual([7, 0]);
    expect(report.summary.sitesWithDroppedEvents).toBe(1);
    const markdown = await readFile(join(dir, 'report.md'), 'utf8');
    expect(markdown).toContain('| 1 | lost.example | ok (200), 7 events lost |');
    expect(markdown).toContain('On 1 site(s) some API calls were seen but not recorded');
    expect(markdown).toContain('| 2 | clean.example | ok (200) |');
  });

  it('takes no host or vendor from the credentials of a URL (radar-r4-1)', async () => {
    const url = 'https://cdn.vendor.test:akam@ads.example/akam/13/x.js';
    await writeSite(1, 'one.example', [canvas(1, url, 'https://one.example/')], []);
    await writeRun('||vendor.test^\n');
    const report = await buildReport(store);
    expect(report.sites[0]?.findings[0]?.scripts[0]).toMatchObject({
      url: 'https://ads.example/akam/13/x.js',
      serving: 'third-party',
    });
    expect(report.sites[0]?.vendors).toEqual([]);
  });
});
