/**
 * A crawl run: launches Chromium, visits every target with a bounded number of parallel contexts
 * and writes run.json, the per-site evidence and the report.
 *
 * Safety defaults:
 * - only local targets unless `allowRemote` is set;
 * - Chromium runs with its sandbox;
 * - all browser traffic goes through a per-visit filtering proxy that connects only to public
 *   addresses (and, for a local target, to that target's own host and port); the browser-wide
 *   proxy goes nowhere, and WebRTC may not send UDP outside a proxy;
 * - robots.txt is honoured for every top-level page;
 * - every visit has a hard deadline, and every target gets a site record;
 * - the User-Agent names Radar and links to its documentation.
 */

import { cp, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { DETECTOR_VERSION } from '@nunchi/extension/core';
import { type Browser, type BrowserContextOptions, chromium, type LaunchOptions } from 'playwright';
import { BrowserPool } from './browser-pool.ts';
import {
  DEFAULT_EGRESS,
  type EgressPolicy,
  exemptionFor,
  withDeniedAddresses,
  withExemptions,
  withNat64Prefixes,
} from './egress.ts';
import { type Isolation, isolationOf, requireIsolation } from './isolation.ts';
import { MAX_PAGES } from './links.ts';
import { type NetworkPolicy, originOf } from './network-policy.ts';
import { observerScript } from './observer.ts';
import { buildReport, type Report } from './report.ts';
import { RobotsChecker } from './robots.ts';
import { type CnameResolver, systemCnameResolver } from './serving.ts';
import { RunStore, sha256Hex } from './store.ts';
import { isLocalOnlyHost, remoteTargets, type Target } from './targets.ts';
import { DEFAULT_VENDORS, type VendorRule } from './vendors.ts';
import { CRAWLER_INFO_URL, CRAWLER_TOKEN, RADAR_VERSION } from './version.ts';
import { emptyRecord, type SiteRecord, type VisitOptions, visitSite } from './visit.ts';

export interface CrawlOptions {
  targets: Target[];
  outDir: string;
  concurrency: number;
  timeoutMs: number;
  settleMs: number;
  allowRemote: boolean;
  respectRobots: boolean;
  headless: boolean;
  /**
   * Pages per site, the home page included (default 1): the others are the home page's first
   * links to other pages of the site, each visited on its own after the home page (links.ts).
   */
  pages?: number;
  /** Milliseconds between the visits of a site's pages (default LINK_PAUSE_MS). */
  linkPauseMs?: number;
  /** Chromium's sandbox, on unless set to false (for hosts where it cannot start). */
  sandbox?: boolean;
  /**
   * The operator states that this machine is a disposable container or VM. Public crawls run only
   * then; a container Radar recognises is recorded, but does not stand in for this.
   */
  isolated?: boolean;
  /**
   * Public addresses the crawl must never connect to besides this machine's own: the public
   * addresses of the machine that runs this container or VM, and of the router.
   */
  denyAddresses?: readonly string[];
  /** NAT64 prefixes of this network's own (`--nat64-prefix`). */
  nat64Prefixes?: readonly string[];
  /**
   * The operator states that a firewall drops traffic from this environment to the host and the
   * router. A public crawl needs this or `denyAddresses`.
   */
  hostUnreachable?: boolean;
  vendors: VendorRule[];
  blocklistFiles: string[];
  list: { path?: string; id?: string; sha256?: string };
  /** Extra Chromium flags and launch options. */
  launch?: LaunchOptions;
  /** Where crawl traffic may go; the self-test confines it to its synthetic web. */
  egress?: EgressPolicy;
  /** Hosts the browser-side route policy never blocks. */
  policy?: NetworkPolicy;
  /** Added to the navigation timeout and settle time to form each visit's deadline. */
  deadlineMarginMs?: number;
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
    /** Pages per site, the home page included. Absent when one (and in runs before `--pages`). */
    pages?: number;
    /** Milliseconds between the visits of a site's pages. Absent when only home pages were visited. */
    linkPauseMs?: number;
    /**
     * Chromium's sandbox. Absent in runs made before the per-visit proxy, the sandbox and
     * robots.txt for every page (before review round 1 of Radar v0).
     */
    sandbox?: boolean;
    /** Addresses denied with --deny-address, besides this machine's own (count only). */
    deniedAddresses?: number;
    /** NAT64 prefixes given with --nat64-prefix (count only). */
    nat64Prefixes?: number;
    /**
     * --host-unreachable: a firewall drops traffic to the host and the router. Absent in runs
     * made before review round 3 of Radar v0.
     */
    hostUnreachable?: boolean;
  };
  /**
   * Whether the operator declared a disposable machine (--isolated) and which container Radar
   * recognised. Runs made before review round 3 of Radar v0 recorded `{ kind }` instead.
   */
  isolation?: Isolation;
  vendors: string;
  blocklists: { file: string; sha256: string }[];
}

/** Chromium flags for every crawl: software WebGL so WebGL calls run, and no direct WebRTC UDP. */
const CHROMIUM_FLAGS = [
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
];

/**
 * The browser-wide proxy. Every visit context sets its own filtering proxy, so this one only
 * catches traffic outside a visit, which then fails. `<-loopback>` keeps Chromium from sending
 * loopback traffic around any proxy.
 */
export const DEAD_PROXY = { server: 'http://127.0.0.1:9', bypass: '<-loopback>' };

const ROBOTS_TIMEOUT_MS = 10_000;
const DEFAULT_DEADLINE_MARGIN_MS = 30_000;

export function launchOptions(
  options: Pick<CrawlOptions, 'headless' | 'sandbox' | 'launch'>,
): LaunchOptions {
  return {
    headless: options.headless,
    ...options.launch,
    chromiumSandbox: options.sandbox !== false,
    proxy: DEAD_PROXY,
    args: [...CHROMIUM_FLAGS, ...(options.launch?.args ?? [])],
  };
}

export async function crawl(options: CrawlOptions): Promise<{ store: RunStore; report: Report }> {
  const log = options.log ?? (() => {});
  const remote = remoteTargets(options.targets);
  if (remote.length > 0 && !options.allowRemote) {
    throw new Error(
      `${remote.length} target(s) are on the public internet (first: ${remote[0]?.url}). ` +
        'Radar only crawls local targets unless --allow-remote is given.',
    );
  }
  // Checked before anything is written or launched.
  const isolation = isolationOf(options.isolated === true);
  requireIsolation(remote.length, isolation, {
    deniedAddresses: options.denyAddresses?.length ?? 0,
    hostUnreachable: options.hostUnreachable === true,
  });

  const pages = options.pages ?? 1;
  if (!Number.isInteger(pages) || pages < 1 || pages > MAX_PAGES) {
    throw new Error(`pages per site must be 1 to ${MAX_PAGES}, not ${pages}`);
  }
  const linkPauseMs = options.linkPauseMs ?? LINK_PAUSE_MS;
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

  const pool = new BrowserPool(() => chromium.launch(launchOptions(options)));
  try {
    const browser = await pool.get();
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
        // Absent with one page, so a run without --pages records what it did before (radar-p25-4).
        ...(pages > 1 ? { pages, linkPauseMs } : {}),
        sandbox: options.sandbox !== false,
        deniedAddresses: options.denyAddresses?.length ?? 0,
        nat64Prefixes: options.nat64Prefixes?.length ?? 0,
        hostUnreachable: options.hostUnreachable === true,
      },
      isolation,
      vendors: 'inputs/vendors.json',
      blocklists,
    };
    await store.writeJson('run.json', info);

    const egress = withNat64Prefixes(
      withDeniedAddresses(options.egress ?? DEFAULT_EGRESS, options.denyAddresses ?? []),
      options.nat64Prefixes ?? [],
    );
    const policy = options.policy ?? { allowHosts: [] };
    // A local target may be reached on its local address by its own visit, and its robots.txt
    // by the run's shared robots.txt checker.
    const localTargets = options.targets.filter((t) => isLocalOnlyHost(new URL(t.url).hostname));
    const robots = options.respectRobots
      ? new RobotsChecker({
          policy: withExemptions(
            egress,
            localTargets.map((t) => exemptionFor(t.url)),
          ),
          agent: CRAWLER_TOKEN,
          userAgent,
          timeoutMs: ROBOTS_TIMEOUT_MS,
        })
      : undefined;
    const resolveCname = options.resolveCname ?? systemCnameResolver();
    const logIssuer = issuerRequestLogger(store, log);
    const visitOptions = (target: Target): VisitOptions => {
      const local = isLocalOnlyHost(new URL(target.url).hostname);
      const origin = originOf(target.url);
      return {
        observer,
        egress: withExemptions(egress, local ? [exemptionFor(target.url)] : []),
        routePolicy:
          local && origin
            ? { ...policy, allowOrigins: [...(policy.allowOrigins ?? []), origin] }
            : policy,
        robots,
        userAgent,
        timeoutMs: options.timeoutMs,
        settleMs: options.settleMs,
        deadlineMarginMs: options.deadlineMarginMs ?? DEFAULT_DEADLINE_MARGIN_MS,
        resolveCname,
        contextOptions,
        onIssuerRequest: logIssuer(target),
        collectLinks: pages - 1,
      };
    };
    const failedRecord = async (target: Target, error: unknown, started: number) => {
      // Every target gets a record, so no site silently drops out of the report.
      const record = emptyRecord(target, started);
      record.status = 'error';
      record.error = (error as Error).message.split('\n')[0] ?? 'visit failed';
      record.durationMs = Date.now() - started;
      await store
        .writeJson(store.sitePath(store.siteKey(target), 'site.json'), record)
        .catch((writeError: unknown) =>
          log(`could not write the record of ${target.domain}: ${String(writeError)}`),
        );
      return record;
    };
    const logRecord = (target: Target, record: SiteRecord) =>
      log(
        `${record.status.padEnd(18)} ${target.rank} ${target.domain}${target.page === undefined ? '' : ` page ${target.page}`} (${record.events} events)`,
      );

    await visitAll(
      options.targets,
      options.concurrency,
      async (target) => {
        const home = await visitSite(await pool.get(), target, store, visitOptions(target));
        // The linked pages one after the other, each a visit of its own in a new context.
        for (const [i, url] of (home.links ?? []).entries()) {
          // A pause, so the pages of one site are not requested back to back.
          await new Promise((resolve) => setTimeout(resolve, linkPauseMs));
          const page: Target = { ...target, url, page: i + 2 };
          const started = Date.now();
          let record: SiteRecord;
          try {
            record = await visitSite(await pool.get(), page, store, visitOptions(page));
          } catch (error) {
            record = await failedRecord(page, error, started);
          }
          logRecord(page, record);
        }
        return home;
      },
      failedRecord,
      logRecord,
    );

    info.finishedAt = new Date().toISOString();
    await store.writeJson('run.json', info);
  } finally {
    await pool.closeAll();
  }
  const report = await buildReport(store);
  return { store, report };
}

/** The pause between the visits of a site's pages: each also fetches robots.txt and the page twice. */
export const LINK_PAUSE_MS = 1000;

/** The run-wide log of "CA Issuers" requests (review finding radar-r4-4). */
export const ISSUER_LOG = 'issuer-requests.jsonl';

/**
 * Logs every "CA Issuers" request of the run as it is made, with the visit it was made for, so a
 * request that comes after its visit's record was written is still on record.
 */
export function issuerRequestLogger(
  store: RunStore,
  log: (line: string) => void,
): (target: Target) => (url: string) => void {
  // One append at a time, so the log keeps the order of the requests.
  let writing: Promise<void> = Promise.resolve();
  return (target) => (url) => {
    const row = { url, rank: target.rank, domain: target.domain, at: new Date().toISOString() };
    writing = writing
      .then(() => store.appendJsonl(ISSUER_LOG, row))
      .catch((error: unknown) => log(`could not log a CA Issuers request: ${String(error)}`));
  };
}

/**
 * Visits every target with `concurrency` workers. A visit that throws still produces a record
 * (from `failed`), and the next target is taken up.
 */
export async function visitAll<R>(
  targets: readonly Target[],
  concurrency: number,
  visit: (target: Target) => Promise<R>,
  failed: (target: Target, error: unknown, started: number) => Promise<R>,
  done: (target: Target, record: R) => void = () => {},
): Promise<R[]> {
  const records: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const target = targets[next++];
      if (!target) break;
      const started = Date.now();
      let record: R;
      try {
        record = await visit(target);
      } catch (error) {
        record = await failed(target, error, started);
      }
      records.push(record);
      done(target, record);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return records;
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
