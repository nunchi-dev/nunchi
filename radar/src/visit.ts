/**
 * One site visit, bounded by a hard deadline:
 *
 * 1. robots.txt of the target and a header-only pre-flight of its redirect chain, which checks the
 *    network policy and robots.txt before each hop is requested (preflight.ts);
 * 2. a fresh browser context whose traffic all goes through a per-visit filtering proxy that only
 *    connects to public addresses or to the target itself (proxy.ts), with the observer in every
 *    frame, the HAR recorder on and later top-level navigations held to robots.txt;
 * 3. load, scroll, wait. When the deadline passes, the context is closed and the visit ends with
 *    status `timeout`;
 * 4. a robots.txt check of every top-level page the browser fetched, within a budget of origins
 *    and time. If one is disallowed, or they cannot all be checked within the budget, the evidence
 *    of the visit is discarded; otherwise it is written (site.json, events.jsonl, scripts.json,
 *    network.har, blobs). CNAME lookups of same-site script hosts have a budget of their own.
 */

import { rm } from 'node:fs/promises';
import { type PageEvent, parseBatch, RADAR_BINDING_NAME, sameSite } from '@nunchi/extension/core';
import type { Browser, BrowserContext, BrowserContextOptions, Page, Request } from 'playwright';
import type { EgressPolicy } from './egress.ts';
import { type DocumentFrame, type FrameRecord, FrameTracker } from './frames.ts';
import { headerSaysNofollow, pickLinks, readLinks } from './links.ts';
import { applyNetworkPolicy, type BlockedRequest, type NetworkPolicy } from './network-policy.ts';
import type { ObserverScript } from './observer.ts';
import { OriginTracker } from './origins.ts';
import { preflight } from './preflight.ts';
import { type Connection, PROXY_MARKER, startFilteringProxy } from './proxy.ts';
import type { RobotsChecker, RobotsDecision, RobotsView } from './robots.ts';
import { ScriptCollector } from './scripts.ts';
import {
  attributableUrl,
  type CnameResolver,
  MAX_URL_LENGTH,
  sameSiteSubhosts,
} from './serving.ts';
import type { RunStore } from './store.ts';
import type { Target } from './targets.ts';

export type SiteStatus =
  | 'ok'
  | 'http-error'
  | 'timeout'
  | 'error'
  /** robots.txt disallows the target, a redirect hop or a page the browser reached. */
  | 'skipped-robots'
  /** robots.txt could not be fetched (5xx, 429, network error), which disallows crawling. */
  | 'robots-unreachable'
  /** robots.txt could not be fetched because its host's certificate does not verify. */
  | 'robots-tls-error'
  /** The target, a redirect hop or robots.txt leads to a local address. */
  | 'blocked-by-policy'
  /**
   * A linked page (`--pages`) that led to another site: a redirect hop or a page the browser
   * reached is not of the site. Its evidence is discarded, since it is not the site's.
   */
  | 'left-site';

export interface SiteRecord {
  rank: number;
  domain: string;
  url: string;
  /** A linked page of the site visited besides its home page: its number (see `Target.page`). */
  page?: number;
  /**
   * The home page's links to other pages of the site that Radar visits next (`--pages`), in
   * order (links.ts). Absent for other pages, and when no linked pages were asked for.
   */
  links?: string[];
  finalUrl?: string;
  status: SiteStatus;
  httpStatus?: number;
  error?: string;
  startedAt: string;
  durationMs: number;
  events: number;
  documents: number;
  suppressed: Record<string, number>;
  /** Observer events lost on the way: too large for a batch, cut by a limit or not delivered. */
  droppedEvents: number;
  blockedRequests: BlockedRequest[];
  /** CNAME chains of same-site script hosts other than the page host. */
  cnames: Record<string, string[]>;
  /**
   * Same-site script hosts whose CNAME is not known: their lookup was cut short by the per-host
   * limit or the budget, or not made once the lookups ran out of their budget. Absent in runs
   * made before review round 3 of Radar v0, which counted only the hosts not looked up.
   */
  cnamesUncheckedHosts?: string[];
  /** How many hosts `cnamesUncheckedHosts` lists. */
  cnamesUnchecked?: number;
  robots: RobotsDecision;
  /** The pre-flight's redirect chain in request order, and why it stopped early. */
  preflight: { chain: string[]; error?: string };
  /** Top-level navigation requests of the browser, redirect hops and popups included. */
  navigations: string[];
  /** Top-level navigations not made because robots.txt disallows them. */
  refusedNavigations: string[];
  /**
   * Top-level navigations of a linked page (`--pages`) to another site, not made: the page
   * stays, and what it did is still the site's.
   */
  offSiteNavigations?: string[];
  /**
   * Hosts the proxy connected to, with the addresses it was allowed to try, in order. Runs made
   * before review round 2 of Radar v0 record the one address used, as `address`.
   */
  connections: Connection[];
  /**
   * The frames of the visit as Radar saw them, and the frame each reporting document sent its
   * batches from (frames.ts). Inline code is placed by them (placement.ts). Absent in runs made
   * before review round 3 of Radar v0, whose inline code is reported as `unknown-document`.
   */
  frames?: FrameRecord[];
  documentFrames?: DocumentFrame[];
  /**
   * Batches dropped because their document had reported from another frame, so they did not come
   * from that document's observer. Their events are counted in `droppedEvents`.
   */
  misroutedBatches?: number;
  /**
   * Runs made in review round 2 of Radar v0: the URLs of the frames that contained each frame
   * document. No longer written or read: a page could report a batch under any document's name.
   */
  frameParents?: Record<string, string[]>;
  /**
   * The "CA Issuers" URLs Radar requested for the visit, in order: issuer certificates that a
   * server of a robots.txt or pre-flight request left out of its chain (http-client.ts). They are
   * requests to certificate authorities, not page visits, and robots.txt is not checked for them.
   * Absent when there were none; at most MAX_ISSUER_REQUESTS.
   */
  issuerRequests?: string[];
  /**
   * The evidence of the visit was discarded: robots.txt disallows a page the browser reached, or
   * a linked page led to another site (`left-site`).
   */
  discarded?: boolean;
}

/** The most "CA Issuers" requests one visit records. */
export const MAX_ISSUER_REQUESTS = 64;

/**
 * Notes a "CA Issuers" request in the record (`issuerRequests`) and tells `run`, the run-wide log.
 * A robots.txt fetch the visit started can outlive it, so a request can come after the record was
 * written; the run-wide log has it then (review finding radar-r4-4).
 */
export function issuerLog(record: SiteRecord, run?: (url: string) => void): (url: string) => void {
  return (url) => {
    const kept = url.slice(0, MAX_URL_LENGTH);
    run?.(kept);
    const requests = record.issuerRequests ?? [];
    if (requests.length >= MAX_ISSUER_REQUESTS) return;
    requests.push(kept);
    record.issuerRequests = requests;
  };
}

export interface VisitOptions {
  observer: ObserverScript;
  /** Egress policy of this visit (proxy, pre-flight). */
  egress: EgressPolicy;
  /** Browser-side route policy of this visit. */
  routePolicy: NetworkPolicy;
  /** Shared robots.txt checker; undefined with --ignore-robots. */
  robots: RobotsChecker | undefined;
  userAgent: string;
  timeoutMs: number;
  settleMs: number;
  /** Added to the navigation timeout and the settle time to form the visit's deadline. */
  deadlineMarginMs: number;
  resolveCname: CnameResolver;
  contextOptions: BrowserContextOptions;
  /** Root certificates the pre-flight trusts instead of Node's defaults (see GetOptions.roots). For tests. */
  roots?: readonly string[];
  /** Told every "CA Issuers" request made for the visit, also after its record was written. */
  onIssuerRequest?: (url: string) => void;
  /** How many of the home page's same-site links to record for visits of their own (`--pages`). */
  collectLinks?: number;
}

/** Time for the observer's last batches (flushed every 200 ms) to arrive. */
const FLUSH_GRACE_MS = 600;
const PREFLIGHT_TIMEOUT_MS = 15_000;
/** Bounds on closing the browser context and on the final robots.txt checks. */
const CLOSE_TIMEOUT_MS = 10_000;
/**
 * Bounds on the robots.txt checks after the visit: per check, in all, and in origins. Origins
 * the visit already checked are cached and cost nothing; a page can make the browser pass through
 * many new ones (redirect chains over wildcard subdomains), each with a slow robots.txt.
 */
export const POSTCHECK_LIMITS: PostcheckLimits = {
  perCheckMs: 15_000,
  budgetMs: 30_000,
  maxOrigins: 50,
};
/** Bounds on the CNAME lookups after the visit: per host, in all, and in hosts. */
export const CNAME_LIMITS: CnameLimits = { perHostMs: 10_000, budgetMs: 20_000, maxHosts: 50 };

export function visitDeadlineMs(
  options: Pick<VisitOptions, 'timeoutMs' | 'settleMs' | 'deadlineMarginMs'>,
): number {
  return options.timeoutMs + options.settleMs + FLUSH_GRACE_MS + options.deadlineMarginMs;
}

export function robotsStatus(decision: RobotsDecision): SiteStatus {
  if (decision.reason === 'blocked') return 'blocked-by-policy';
  if (decision.reason === 'unreachable') return 'robots-unreachable';
  if (decision.reason === 'tls') return 'robots-tls-error';
  return 'skipped-robots';
}

export function emptyRecord(target: Target, startedAt: number): SiteRecord {
  return {
    rank: target.rank,
    domain: target.domain,
    url: target.url,
    ...(target.page === undefined ? {} : { page: target.page }),
    status: 'ok',
    startedAt: new Date(startedAt).toISOString(),
    durationMs: 0,
    events: 0,
    documents: 0,
    suppressed: {},
    droppedEvents: 0,
    blockedRequests: [],
    cnames: {},
    robots: { allowed: true, reason: 'ignored' },
    preflight: { chain: [] },
    navigations: [],
    refusedNavigations: [],
    connections: [],
  };
}

const EXPIRED = Symbol('expired');

/** A timer that, once expired, settles every race against it. */
class Deadline {
  expired = false;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly expiry: Promise<typeof EXPIRED>;

  constructor(ms: number) {
    let fire: () => void = () => undefined;
    this.expiry = new Promise((resolve) => {
      fire = () => resolve(EXPIRED);
    });
    this.timer = setTimeout(() => {
      this.expired = true;
      fire();
    }, ms);
  }

  race<T>(promise: Promise<T>): Promise<T | typeof EXPIRED> {
    return Promise.race([promise, this.expiry]);
  }

  clear(): void {
    clearTimeout(this.timer);
  }
}

/** `promise`, or undefined when it has not settled within `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function firstLine(error: unknown): string {
  return (error as Error).message.split('\n')[0] ?? 'failed';
}

/** A navigation of a top-level frame: the page, a redirect hop of it, or a popup. */
export function isTopNavigation(request: Pick<Request, 'isNavigationRequest' | 'frame'>): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame().parentFrame() === null;
  } catch {
    // The first navigation of a popup is issued before its frame exists; frames of the page
    // always exist before their navigations.
    return true;
  }
}

export async function visitSite(
  browser: Browser,
  target: Target,
  store: RunStore,
  options: VisitOptions,
): Promise<SiteRecord> {
  const started = Date.now();
  const key = store.siteKey(target);
  const record = emptyRecord(target, started);
  /** A linked page of the site (`--pages`), not its home page. */
  const linked = target.page !== undefined;
  const noteIssuer = issuerLog(record, options.onIssuerRequest);
  const robots = options.robots?.forVisit(noteIssuer);
  const deadline = new Deadline(visitDeadlineMs(options));
  const finish = async () => {
    deadline.clear();
    record.durationMs = Date.now() - started;
    await store.writeJson(store.sitePath(key, 'site.json'), record);
    return record;
  };
  const timedOut = (stage: string) => {
    record.status = 'timeout';
    record.error = `the visit exceeded its deadline ${stage}`;
    return finish();
  };

  // 1. robots.txt and the redirect pre-flight: nothing disallowed or local is requested.
  if (robots) {
    const decision = await deadline.race(robots.check(target.url));
    if (decision === EXPIRED) return timedOut('while fetching robots.txt');
    record.robots = decision;
    if (!decision.allowed) {
      record.status = robotsStatus(decision);
      return finish();
    }
  }
  const pre = await deadline.race(
    preflight(target.url, {
      policy: options.egress,
      userAgent: options.userAgent,
      timeoutMs: Math.min(options.timeoutMs, PREFLIGHT_TIMEOUT_MS),
      ...(robots ? { robots } : {}),
      ...(options.roots ? { roots: options.roots } : {}),
      onIssuerRequest: noteIssuer,
      // A linked page's redirect to another site ends the pre-flight unrequested (below).
      ...(linked ? { stopAt: (url: string) => !sameSite(url, target.url) } : {}),
    }),
  );
  if (pre === EXPIRED) return timedOut('during the redirect pre-flight');
  record.preflight = { chain: pre.chain };
  if (pre.kind === 'robots') {
    record.robots = pre.decision;
    record.status = robotsStatus(pre.decision);
    return finish();
  }
  if (pre.kind === 'blocked') {
    record.status = 'blocked-by-policy';
    record.error = `${pre.url} resolves to ${pre.target} address ${pre.address}`;
    record.blockedRequests.push({
      url: pre.url,
      target: pre.target,
      kind: 'http',
      address: pre.address,
      via: 'preflight',
    });
    return finish();
  }
  // A linked page is the site's only while it stays on the site: a same-site link can redirect
  // elsewhere (`/out?u=…`).
  const offSite = (url: string) => linked && !sameSite(url, target.url);
  const leaving = pre.chain.find(offSite);
  if (leaving !== undefined) {
    record.status = 'left-site';
    record.error = `${leaving} is not of the site`;
    return finish();
  }
  // A pre-flight network error decides nothing: the browser tries under the same proxy policy,
  // and the robots.txt check after the visit covers the pages it reaches.
  if (pre.kind === 'error') record.preflight.error = pre.error;

  // 2-3. The browser visit; all of its traffic goes through the filtering proxy.
  const proxy = await startFilteringProxy(options.egress);
  const harPath = store.path(store.sitePath(key, 'network.har'));
  const events: PageEvent[] = [];
  const documents = new Set<string>();
  const frames = new FrameTracker();
  const origins = new OriginTracker();
  const tracked = new WeakSet<Page>();
  const track = (page: Page) => {
    if (tracked.has(page)) return;
    tracked.add(page);
    frames.page(page);
    page.on('frameattached', (frame) => frames.frame(frame));
    page.on('framenavigated', (frame) => {
      // A frame of another site can be in a process of its own. A move within the document, or to
      // another of its site, changes nothing about that.
      if (frames.navigated(frame) && frame.parentFrame()) void origins.frame(frame);
    });
  };
  const collector = new ScriptCollector(store);
  const fetchedNavigations = new Set<string>();
  const collectLinks = linked ? 0 : (options.collectLinks ?? 0);
  let hrefs: unknown = [];
  /** The page the home page's server redirects ended on, whose site its links must be of. */
  let linkBase: string | undefined;
  let context: BrowserContext | undefined;
  let closing = false;

  const browse = async () => {
    const created = await browser.newContext({
      ...options.contextOptions,
      // `<-loopback>` keeps Chromium from sending loopback requests around the proxy.
      proxy: { server: proxy.url, bypass: '<-loopback>' },
      recordHar: { path: harPath, mode: 'full', content: 'omit' },
      serviceWorkers: 'block',
    });
    context = created;
    if (closing) {
      // The deadline passed while the context was being created.
      await created.close().catch(() => undefined);
      return;
    }
    if (robots) await guardNavigations(created, robots, record.refusedNavigations);
    if (linked) {
      record.offSiteNavigations = [];
      await keepOnSite(created, target.url, record.offSiteNavigations);
    }
    await applyNetworkPolicy(created, options.routePolicy, record.blockedRequests);
    // The visited page and every popup, with their frames, from the moment they exist.
    created.on('page', (page) => {
      track(page);
      void origins.page(page);
    });
    await created.exposeBinding(RADAR_BINDING_NAME, (source, json: unknown) => {
      const batch = parseBatch(json);
      if (!batch) return;
      // The frame that called the binding, not what the page says about itself.
      if (!frames.report(batch.doc.id, batch.doc.url, source.frame)) {
        record.droppedEvents += batch.events.length;
        return;
      }
      documents.add(batch.doc.id);
      for (const event of batch.events) events.push({ ...event, doc: batch.doc });
      for (const [api, count] of Object.entries(batch.suppressed ?? {})) {
        // The page names these keys; only the record's own entries are counts.
        const previous = Object.hasOwn(record.suppressed, api) ? record.suppressed[api] : 0;
        record.suppressed[api] = (previous ?? 0) + count;
      }
      record.droppedEvents += batch.dropped ?? 0;
    });
    await created.addInitScript({ content: options.observer.code });
    created.on('request', (request) => {
      if (isTopNavigation(request)) record.navigations.push(request.url());
    });
    created.on('response', (response) => {
      collector.onResponse(response);
      if (isTopNavigation(response.request()) && !response.headers()[PROXY_MARKER]) {
        fetchedNavigations.add(response.url());
      }
    });

    const page = await created.newPage();
    track(page);
    await origins.page(page);
    let lastNavigation = target.url;
    page.on('request', (request) => {
      try {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
          lastNavigation = request.url();
        }
      } catch {
        // No frame yet: not a navigation of this page's main frame.
      }
    });
    try {
      const response = await page.goto(target.url, {
        waitUntil: 'load',
        timeout: options.timeoutMs,
      });
      const refusal = response?.headers()[PROXY_MARKER];
      if (refusal === 'blocked') {
        record.status = 'blocked-by-policy';
        record.error = `${response?.url()} resolves to a local address`;
      } else if (refusal) {
        record.status = 'error';
        record.error = `the proxy could not reach ${response?.url()} (${refusal})`;
      } else if (response) {
        record.httpStatus = response.status();
        if (response.status() >= 400) record.status = 'http-error';
      }
      if (!refusal) {
        await page
          .evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
          .catch(() => undefined);
        await page.waitForTimeout(options.settleMs);
        // The page's links, for visits of their own; the page wrote them, which is why only
        // same-site page URLs are taken from them (links.ts). Not when a script has since moved
        // the page to another site, or the site asks crawlers not to follow its links.
        linkBase = response?.url() ?? target.url;
        const follow = !headerSaysNofollow(response?.headers()['x-robots-tag']);
        if (collectLinks > 0 && follow && sameSite(page.url(), linkBase)) {
          hrefs = await readLinks(page);
        }
      }
    } catch (error) {
      // A refused HTTPS tunnel reaches the page only as a tunnel error; the proxy knows why.
      const host = hostOf(lastNavigation);
      const decision = host ? proxy.decisionFor(host) : undefined;
      if (decision && !decision.ok && decision.reason === 'blocked') {
        record.status = 'blocked-by-policy';
        record.error = `${lastNavigation} resolves to ${decision.target} address ${decision.address}`;
      } else if (decision && !decision.ok) {
        record.status = 'error';
        record.error = `could not resolve ${host}: ${decision.error}`;
      } else {
        const message = firstLine(error);
        record.status = /timeout/i.test(message) ? 'timeout' : 'error';
        record.error = message;
      }
    }
    record.finalUrl = page.url();
    await page.waitForTimeout(FLUSH_GRACE_MS).catch(() => undefined);
  };

  const browsing = browse().catch((error: unknown) => {
    if (!deadline.expired) {
      record.status = 'error';
      record.error = firstLine(error);
    }
  });
  const outcome = await deadline.race(browsing);
  closing = true;
  // Closing the context also ends whatever the page was still doing (a busy main thread, a
  // never-ending script), so `browsing` settles.
  await within(context?.close() ?? Promise.resolve(), CLOSE_TIMEOUT_MS).catch(() => undefined);
  await within(browsing, CLOSE_TIMEOUT_MS);
  await proxy.close();
  if (outcome === EXPIRED) {
    record.status = 'timeout';
    record.error = 'the visit exceeded its deadline';
  }
  record.blockedRequests.push(...proxy.blocked);
  record.connections = proxy.connections();
  if (frames.misrouted > 0) record.misroutedBatches = frames.misrouted;
  if (record.offSiteNavigations?.length === 0) delete record.offSiteNavigations;

  // A linked page that a redirect took to another site showed that site, not this one.
  if (linked) {
    const left = [...fetchedNavigations, record.finalUrl ?? target.url].find(
      // An error page (`chrome-error:`) or `about:blank` is no other site.
      (url) => /^https?:/i.test(url) && offSite(url),
    );
    if (left !== undefined) {
      record.status = 'left-site';
      record.error = `${left} is not of the site`;
      record.discarded = true;
    }
  }

  // 4. Every top-level page the browser fetched must be allowed by robots.txt. A linked page that
  // left the site is discarded already, and another site's robots.txt is not asked for.
  if (robots && record.status !== 'left-site') {
    const refusal = await checkReachedPages(robots, fetchedNavigations);
    if (refusal) {
      record.robots = refusal;
      record.status = robotsStatus(refusal);
      record.discarded = true;
    }
  }
  if (record.discarded) {
    // What was counted of the pages' calls is evidence of them too.
    record.suppressed = {};
    record.droppedEvents = 0;
    await collector.discard();
    await rm(harPath, { force: true });
    return finish();
  }
  // What the frames held is evidence of the pages too: kept only with the rest of it.
  record.frames = frames.frames;
  record.documentFrames = frames.documents((id) => origins.of(id));

  const scripts = await collector.commit();
  // Scripts are classified against the top-level page their document was in (review finding
  // radar-r4-2): look up the same-site hosts of every such page.
  const pages = classificationPages(target.url, record.finalUrl, frames.frames, frames.documents());
  const scriptUrls = scripts.map((s) => s.url);
  const hosts = [...new Set(pages.flatMap((page) => sameSiteSubhosts(scriptUrls, page)))].sort();
  const { cnames, unchecked } = await lookupCnames(hosts, options.resolveCname);
  record.cnames = cnames;
  if (unchecked.length > 0) {
    record.cnamesUnchecked = unchecked.length;
    record.cnamesUncheckedHosts = unchecked;
  }
  record.events = events.length;
  record.documents = documents.size;
  if (collectLinks > 0 && (record.status === 'ok' || record.status === 'http-error')) {
    record.links = pickLinks(hrefs, linkBase ?? target.url, collectLinks);
  }
  await store.writeJsonl(store.sitePath(key, 'events.jsonl'), events);
  await store.writeJson(store.sitePath(key, 'scripts.json'), scripts);
  return finish();
}

export interface CnameLimits {
  perHostMs: number;
  budgetMs: number;
  maxHosts: number;
}

/**
 * Looks up the CNAME chains of `hosts` in turn, within `limits`. The hosts are the page's own
 * site's, so their DNS answers are the site's to make slow. `unchecked` lists the hosts whose
 * CNAME is not known (review finding radar-r3-5): a lookup cut short by a limit says nothing
 * about it, and hosts left when the budget runs out are not looked up. A lookup that fails is
 * read as no CNAME, as a browser's resolver would leave the name unresolved.
 */
export async function lookupCnames(
  hosts: readonly string[],
  resolve: CnameResolver,
  limits: CnameLimits = CNAME_LIMITS,
): Promise<{ cnames: Record<string, string[]>; unchecked: string[] }> {
  const started = Date.now();
  const cnames: Record<string, string[]> = {};
  const unchecked: string[] = [];
  for (const [i, host] of hosts.entries()) {
    const remaining = limits.budgetMs - (Date.now() - started);
    if (i >= limits.maxHosts || remaining <= 0) {
      unchecked.push(...hosts.slice(i));
      break;
    }
    const chain = await within(
      resolve(host).catch(() => []),
      Math.min(limits.perHostMs, remaining),
    );
    if (chain === undefined) unchecked.push(host);
    else if (chain.length > 0) cnames[host] = chain;
  }
  return { cnames, unchecked };
}

export interface PostcheckLimits {
  /** Time for one robots.txt check. */
  perCheckMs: number;
  /** Time for all of them. */
  budgetMs: number;
  /** Distinct origins checked. */
  maxOrigins: number;
}

/**
 * Checks robots.txt for every page a visit reached, within `limits`. Returns the decision that
 * makes the visit's evidence unusable: a page robots.txt disallows, a robots.txt that could not be
 * fetched, or pages that could not all be checked within the budget. Undefined when all are
 * allowed.
 */
export async function checkReachedPages(
  robots: Pick<RobotsView, 'check'>,
  urls: Iterable<string>,
  limits: PostcheckLimits = POSTCHECK_LIMITS,
): Promise<RobotsDecision | undefined> {
  const started = Date.now();
  const origins = new Set<string>();
  const overBudget = (url: string): RobotsDecision => ({
    allowed: false,
    reason: 'unreachable',
    url,
    error: `robots.txt checks of the pages the visit reached took longer than ${limits.budgetMs} ms in all`,
  });
  for (const url of urls) {
    let origin: string;
    try {
      const parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol)) continue;
      origin = parsed.origin;
    } catch {
      continue;
    }
    origins.add(origin);
    if (origins.size > limits.maxOrigins) {
      return {
        allowed: false,
        reason: 'unreachable',
        url,
        error: `the visit reached pages on more than ${limits.maxOrigins} origins; robots.txt was not checked for all of them`,
      };
    }
    const remaining = limits.budgetMs - (Date.now() - started);
    if (remaining <= 0) return overBudget(url);
    const allowance = Math.min(limits.perCheckMs, remaining);
    const decision = await within(
      robots.check(url).catch(
        (error: unknown): RobotsDecision => ({
          allowed: false,
          reason: 'unreachable',
          url,
          error: firstLine(error),
        }),
      ),
      allowance,
    );
    if (decision === undefined) {
      return allowance < limits.perCheckMs
        ? overBudget(url)
        : { allowed: false, reason: 'unreachable', url, error: 'robots.txt check timed out' };
    }
    if (!decision.allowed) return decision;
  }
  return undefined;
}

/**
 * Holds top-level navigations made after the visit started (by script, a link or a popup) to
 * robots.txt before they are sent. A refused navigation is aborted the way a cancelled one is, so
 * the current document stays. Redirect hops never reach route handlers; the pre-flight and the
 * check after the visit cover them.
 */
async function guardNavigations(
  context: BrowserContext,
  robots: RobotsView,
  refused: string[],
): Promise<void> {
  await context.route(
    (url) => /^https?:$/.test(url.protocol) && robots.peek(url.href)?.allowed !== true,
    async (route) => {
      try {
        const request = route.request();
        if (!isTopNavigation(request)) {
          await route.fallback();
          return;
        }
        const decision = await robots.check(request.url());
        if (decision.allowed) {
          await route.fallback();
          return;
        }
        refused.push(request.url());
        await route.abort('aborted');
      } catch {
        // The context closed while the decision was pending.
      }
    },
  );
}

/**
 * Holds a linked page's top-level navigations (by script, a link or a popup) to the site of
 * `siteUrl`: one to another site is aborted the way a cancelled one is, so the page stays and
 * what it did is still the site's. Redirect hops never reach route handlers; the pre-flight and
 * the check after the visit cover them.
 */
async function keepOnSite(
  context: BrowserContext,
  siteUrl: string,
  refused: string[],
): Promise<void> {
  await context.route(
    (url) => /^https?:$/.test(url.protocol) && !sameSite(url.href, siteUrl),
    async (route) => {
      try {
        const request = route.request();
        if (!isTopNavigation(request)) {
          await route.fallback();
          return;
        }
        refused.push(request.url());
        await route.abort('aborted');
      } catch {
        // The context closed meanwhile.
      }
    },
  );
}

/**
 * The top-level pages scripts can be classified against (placement.ts `pageUrl`): the target, the
 * page the visit ended on, the documents of each tab's top-level frame, and the top-level page of
 * every frame.
 */
export function classificationPages(
  targetUrl: string,
  finalUrl: string | undefined,
  frames: readonly FrameRecord[],
  documents: readonly DocumentFrame[],
): string[] {
  const urls = [targetUrl, finalUrl ?? ''];
  for (const frame of frames) {
    if (frame.container === undefined) urls.push(...frame.urls);
    else if (frame.top !== undefined) urls.push(frame.top);
  }
  for (const doc of documents) {
    const frame = doc.frame === undefined ? undefined : frames[doc.frame];
    if (frame && frame.container === undefined && doc.url !== undefined) urls.push(doc.url);
  }
  const pages = new Set<string>();
  for (const url of urls) {
    const page = attributableUrl(url);
    if (page && hostOf(page) !== undefined) pages.add(page);
  }
  return [...pages];
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}
