/**
 * A crawl run: launches Chromium, visits every target with a bounded number of parallel contexts
 * and writes run.json, the per-site evidence and the report.
 *
 * Safety defaults: only local targets unless `allowRemote` is set; pages cannot reach loopback or
 * private addresses (network policy) and WebRTC may not send UDP outside a proxy; robots.txt is
 * honoured; the User-Agent names Radar and links to its documentation.
 */

import { cp, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { DETECTOR_VERSION } from '@nunchi/extension/core';
import { type Browser, type BrowserContextOptions, chromium, type LaunchOptions } from 'playwright';
import type { NetworkPolicy } from './network-policy.ts';
import { observerScript } from './observer.ts';
import { buildReport, type Report } from './report.ts';
import { type CnameResolver, systemCnameResolver } from './serving.ts';
import { RunStore, sha256Hex } from './store.ts';
import { remoteTargets, type Target } from './targets.ts';
import { DEFAULT_VENDORS, type VendorRule } from './vendors.ts';
import { CRAWLER_INFO_URL, CRAWLER_TOKEN, RADAR_VERSION } from './version.ts';
import { type SiteRecord, visitSite } from './visit.ts';

export interface CrawlOptions {
  targets: Target[];
  outDir: string;
  concurrency: number;
  timeoutMs: number;
  settleMs: number;
  allowRemote: boolean;
  respectRobots: boolean;
  headless: boolean;
  vendors: VendorRule[];
  blocklistFiles: string[];
  list: { path?: string; id?: string; sha256?: string };
  /** Extra Chromium flags and launch options (the self-test confines the browser with them). */
  launch?: LaunchOptions;
  policy?: NetworkPolicy;
  resolveCname?: CnameResolver;
  log?: (line: string) => void;
}

export interface RunInfo {
  radarVersion: string;
  detectorVersion: string;
  observerSha256: string;
  browser: { name: string; version: string };
  userAgent: string;
  startedAt: string;
  finishedAt?: string;
  list: CrawlOptions['list'];
  targets: number;
  options: {
    concurrency: number;
    timeoutMs: number;
    settleMs: number;
    respectRobots: boolean;
    allowRemote: boolean;
    headless: boolean;
  };
  vendors: string;
  blocklists: { file: string; sha256: string }[];
}

/** Chromium flags for every crawl: software WebGL so WebGL calls run, and no direct WebRTC UDP. */
const CHROMIUM_FLAGS = [
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
];

export async function crawl(options: CrawlOptions): Promise<{ store: RunStore; report: Report }> {
  const log = options.log ?? (() => {});
  const remote = remoteTargets(options.targets);
  if (remote.length > 0 && !options.allowRemote) {
    throw new Error(
      `${remote.length} target(s) are on the public internet (first: ${remote[0]?.url}). ` +
        'Radar only crawls local targets unless --allow-remote is given.',
    );
  }

  const store = await RunStore.open(options.outDir);
  const observer = await observerScript();
  const blocklists: RunInfo['blocklists'] = [];
  for (const [i, file] of options.blocklistFiles.entries()) {
    const text = await readFile(file);
    const name = `inputs/blocklist-${i + 1}-${basename(file)}`;
    await cp(file, store.path(name));
    blocklists.push({ file: name, sha256: sha256Hex(text) });
  }
  await store.writeJson('inputs/vendors.json', options.vendors);

  const browser = await chromium.launch({
    headless: options.headless,
    ...options.launch,
    args: [...CHROMIUM_FLAGS, ...(options.launch?.args ?? [])],
  });
  const userAgent = await crawlerUserAgent(browser);
  const contextOptions: BrowserContextOptions = {
    userAgent,
    viewport: { width: 1366, height: 768 },
    locale: 'en-US',
  };
  const info: RunInfo = {
    radarVersion: RADAR_VERSION,
    detectorVersion: DETECTOR_VERSION,
    observerSha256: observer.sha256,
    browser: { name: 'chromium', version: browser.version() },
    userAgent,
    startedAt: new Date().toISOString(),
    list: options.list,
    targets: options.targets.length,
    options: {
      concurrency: options.concurrency,
      timeoutMs: options.timeoutMs,
      settleMs: options.settleMs,
      respectRobots: options.respectRobots,
      allowRemote: options.allowRemote,
      headless: options.headless,
    },
    vendors: 'inputs/vendors.json',
    blocklists,
  };
  await store.writeJson('run.json', info);

  const records: SiteRecord[] = [];
  let next = 0;
  let active: Browser = browser;
  const worker = async () => {
    while (next < options.targets.length) {
      const target = options.targets[next++];
      if (!target) break;
      try {
        if (!active.isConnected()) {
          active = await chromium.launch({
            headless: options.headless,
            ...options.launch,
            args: [...CHROMIUM_FLAGS, ...(options.launch?.args ?? [])],
          });
        }
        const record = await visitSite(active, target, store, {
          observer,
          policy: options.policy ?? { allowHosts: [] },
          timeoutMs: options.timeoutMs,
          settleMs: options.settleMs,
          respectRobots: options.respectRobots,
          resolveCname: options.resolveCname ?? systemCnameResolver(),
          contextOptions,
        });
        records.push(record);
        log(
          `${record.status.padEnd(14)} ${target.rank} ${target.domain} (${record.events} events)`,
        );
      } catch (error) {
        log(`failed         ${target.rank} ${target.domain}: ${(error as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency) }, worker));
  await active.close().catch(() => undefined);
  if (active !== browser) await browser.close().catch(() => undefined);

  info.finishedAt = new Date().toISOString();
  await store.writeJson('run.json', info);
  const report = await buildReport(store);
  return { store, report };
}

async function crawlerUserAgent(browser: Browser): Promise<string> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const base = await page.evaluate(() => navigator.userAgent);
    return `${base} ${CRAWLER_TOKEN}/${RADAR_VERSION} (+${CRAWLER_INFO_URL})`;
  } finally {
    await context.close();
  }
}

export { DEFAULT_VENDORS };
