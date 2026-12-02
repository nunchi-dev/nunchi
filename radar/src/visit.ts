/**
 * One site visit: a fresh browser context with the observer injected into every frame, the HAR
 * recorder on and local-network requests blocked. Loads the home page, scrolls to the bottom,
 * waits, and writes the raw evidence (site.json, events.jsonl, scripts.json, network.har).
 */

import { type PageEvent, parseBatch, RADAR_BINDING_NAME } from '@nunchi/extension/core';
import type { Browser, BrowserContextOptions } from 'playwright';
import { applyNetworkPolicy, type BlockedRequest, type NetworkPolicy } from './network-policy.ts';
import type { ObserverScript } from './observer.ts';
import { decideRobots, type RobotsDecision } from './robots.ts';
import { ScriptCollector } from './scripts.ts';
import { type CnameResolver, sameSiteSubhosts } from './serving.ts';
import type { RunStore } from './store.ts';
import type { Target } from './targets.ts';
import { CRAWLER_TOKEN } from './version.ts';

export type SiteStatus = 'ok' | 'http-error' | 'timeout' | 'error' | 'skipped-robots';

export interface SiteRecord {
  rank: number;
  domain: string;
  url: string;
  finalUrl?: string;
  status: SiteStatus;
  httpStatus?: number;
  error?: string;
  startedAt: string;
  durationMs: number;
  events: number;
  documents: number;
  suppressed: Record<string, number>;
  blockedRequests: BlockedRequest[];
  /** CNAME chains of same-site script hosts other than the page host. */
  cnames: Record<string, string[]>;
  robots: RobotsDecision;
}

export interface VisitOptions {
  observer: ObserverScript;
  policy: NetworkPolicy;
  timeoutMs: number;
  settleMs: number;
  respectRobots: boolean;
  resolveCname: CnameResolver;
  contextOptions: BrowserContextOptions;
}

/** Time for the observer's last batches (flushed every 200 ms) to arrive. */
const FLUSH_GRACE_MS = 600;
const ROBOTS_TIMEOUT_MS = 10_000;

export async function visitSite(
  browser: Browser,
  target: Target,
  store: RunStore,
  options: VisitOptions,
): Promise<SiteRecord> {
  const started = Date.now();
  const key = store.siteKey(target);
  const record: SiteRecord = {
    rank: target.rank,
    domain: target.domain,
    url: target.url,
    status: 'ok',
    startedAt: new Date(started).toISOString(),
    durationMs: 0,
    events: 0,
    documents: 0,
    suppressed: {},
    blockedRequests: [],
    cnames: {},
    robots: { allowed: true, reason: 'ignored' },
  };

  if (options.respectRobots) {
    record.robots = await checkRobots(browser, target.url, options);
    if (!record.robots.allowed) {
      record.status = 'skipped-robots';
      record.durationMs = Date.now() - started;
      await store.writeJson(store.sitePath(key, 'site.json'), record);
      return record;
    }
  }

  const context = await browser.newContext({
    ...options.contextOptions,
    recordHar: {
      path: store.path(store.sitePath(key, 'network.har')),
      mode: 'full',
      content: 'omit',
    },
    serviceWorkers: 'block',
  });
  const events: PageEvent[] = [];
  const documents = new Set<string>();
  const collector = new ScriptCollector(store);
  try {
    await context.exposeBinding(RADAR_BINDING_NAME, (_source, json: unknown) => {
      const batch = parseBatch(json);
      if (!batch) return;
      documents.add(batch.doc.id);
      for (const event of batch.events) events.push({ ...event, doc: batch.doc });
      for (const [api, count] of Object.entries(batch.suppressed ?? {})) {
        record.suppressed[api] = (record.suppressed[api] ?? 0) + count;
      }
    });
    await context.addInitScript({ content: options.observer.code });
    await applyNetworkPolicy(context, options.policy, record.blockedRequests);
    context.on('response', (response) => collector.onResponse(response));

    const page = await context.newPage();
    try {
      const response = await page.goto(target.url, {
        waitUntil: 'load',
        timeout: options.timeoutMs,
      });
      if (response) {
        record.httpStatus = response.status();
        if (response.status() >= 400) record.status = 'http-error';
      }
      await page
        .evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
        .catch(() => undefined);
      await page.waitForTimeout(options.settleMs);
    } catch (error) {
      const message = (error as Error).message.split('\n')[0] ?? 'navigation failed';
      record.status = /timeout/i.test(message) ? 'timeout' : 'error';
      record.error = message;
    }
    record.finalUrl = page.url();
    await page.waitForTimeout(FLUSH_GRACE_MS).catch(() => undefined);
  } finally {
    await context.close().catch(() => undefined);
  }

  const scripts = await collector.drain();
  const pageUrl =
    record.finalUrl && /^https?:/.test(record.finalUrl) ? record.finalUrl : target.url;
  for (const host of sameSiteSubhosts(
    scripts.map((s) => s.url),
    pageUrl,
  )) {
    const chain = await options.resolveCname(host).catch(() => []);
    if (chain.length > 0) record.cnames[host] = chain;
  }
  record.events = events.length;
  record.documents = documents.size;
  record.durationMs = Date.now() - started;
  await store.writeJsonl(store.sitePath(key, 'events.jsonl'), events);
  await store.writeJson(store.sitePath(key, 'scripts.json'), scripts);
  await store.writeJson(store.sitePath(key, 'site.json'), record);
  return record;
}

async function checkRobots(
  browser: Browser,
  siteUrl: string,
  options: VisitOptions,
): Promise<RobotsDecision> {
  const url = new URL('/robots.txt', siteUrl).href;
  const path = new URL(siteUrl).pathname;
  // Fetched through the browser so it takes the same network path as the visit.
  const context = await browser.newContext(options.contextOptions);
  try {
    await applyNetworkPolicy(context, options.policy, []);
    const page = await context.newPage();
    const response = await page.goto(url, { timeout: ROBOTS_TIMEOUT_MS }).catch(() => null);
    if (!response) return decideRobots(undefined, undefined, CRAWLER_TOKEN, path);
    const text = response.ok() ? await response.text().catch(() => '') : undefined;
    return decideRobots(response.status(), text, CRAWLER_TOKEN, path);
  } finally {
    await context.close().catch(() => undefined);
  }
}
