/**
 * Builds the run report from the stored evidence alone, so `radar report <run>` can recompute it
 * at any time (raw evidence first, ADR 0002): detector findings from events.jsonl, script hashes
 * from scripts.json, vendors from the stored rules, serving from the page URL and recorded CNAMEs,
 * block-list facts from the stored lists.
 */

import { readFile } from 'node:fs/promises';
import {
  analyze,
  type Confidence,
  DETECTOR_VERSION,
  type Facts,
  type Finding,
  type FindingId,
  observedTechniques,
  type PageEvent,
  type ScriptEvidence,
  type Severity,
  sameSite,
  TECHNIQUES,
  type Technique,
} from '@nunchi/extension/core';
import { Blocklist, type RequestType } from './blocklist.ts';
import type { RunInfo } from './crawl.ts';
import { type DocumentPlacement, Placements, UNKNOWN_PLACEMENT } from './placement.ts';
import { renderMarkdown } from './report-markdown.ts';
import type { RobotsDecision } from './robots.ts';
import type { ScriptRecord } from './scripts.ts';
import { classifyServing, cnameChain, FIRST_PARTY_SERVINGS, type Serving } from './serving.ts';
import type { RunStore } from './store.ts';
import { type MatchedBy, type VendorMatch, VendorMatcher, validateVendorRules } from './vendors.ts';
import { REPORT_SCHEMA } from './version.ts';
import type { SiteRecord, SiteStatus } from './visit.ts';

export interface BlocklistFacts {
  /**
   * The URL the code came from matches a rule of one of the lists: the script URL, or for code
   * inline in a frame from another site the frame's URL (as a frame request). Null for code inline
   * in the site's own documents, which has no URL of its own, and for code inline in another
   * site's top-level page or in a document Radar cannot attribute, which are not checked.
   */
  servedUrlListed: boolean | null;
  rule?: string;
  /**
   * The vendor's own copy matches a rule: one of its scripts served from one of its own hosts (as
   * its vendor rule names them) to another site in the run, or its rule hosts. Null when the
   * vendor has no known host.
   */
  vendorHostListed: boolean | null;
  /**
   * Served from the site itself (inline, same host, same site or CNAME) and not matched by the
   * lists, which do match the vendor's own host. Null when that cannot be determined.
   */
  avoidsListByFirstParty: boolean | null;
}

export interface ReportScript {
  url: string;
  line?: number;
  col?: number;
  inline: boolean;
  calls: number;
  sha256?: string;
  bytes?: number;
  serving: Serving;
  /**
   * For code that ran in a document of another site's frame or page: the URL that document is
   * attributed to (its own, or for a srcdoc, about:blank or data: document the document its party
   * is read from, placement.ts). Set for inline code, and for code under a URL of the site that
   * ran in such a document (reported with the document's serving, not as served by the site).
   */
  documentUrl?: string;
  cname?: string[];
  /**
   * A same-site host whose CNAME is not known (its lookup ran out of time), so it may be
   * cloaked: reported as the site's own subdomain, saying so.
   */
  cnameUnknown?: true;
  vendor?: VendorMatch;
  blocklist?: BlocklistFacts;
}

export interface ReportFinding {
  id: FindingId;
  technique: Technique;
  severity: Severity;
  confidence: Confidence;
  facts: Facts;
  count: number;
  /** 1-based line numbers in the site's events.jsonl. */
  eventLines: number[];
  scripts: ReportScript[];
}

export interface ReportVendor {
  id: string;
  name: string;
  matchedBy: MatchedBy[];
  servings: Serving[];
  avoidsListByFirstParty: boolean | null;
}

export interface ReportSite {
  rank: number;
  domain: string;
  url: string;
  finalUrl?: string;
  status: SiteStatus;
  httpStatus?: number;
  error?: string;
  techniques: Technique[];
  vendors: ReportVendor[];
  firstPartyFingerprinting: boolean;
  findings: ReportFinding[];
  blockedLocalRequests: number;
  /** The robots.txt decision that applied: allowed, or why the site was skipped. */
  robots: RobotsDecision;
  /** The visit's evidence was discarded because robots.txt disallows a page it reached. */
  discarded?: boolean;
  /**
   * The site's evidence could not be turned into findings (the message says why); its techniques,
   * vendors and findings are left out and it does not count as visited. The rest of the report is
   * unaffected.
   */
  reportError?: string;
  evidence: { dir: string; site: string; events: string; scripts: string; har: string };
}

export interface ReportSummary {
  sites: number;
  /** Visited sites (`ok`, `http-error`) whose evidence was analysed. */
  completed: number;
  /** Sites whose evidence could not be analysed (`reportError`). */
  reportErrors: number;
  statuses: Partial<Record<SiteStatus, number>>;
  techniques: Record<Technique, number>;
  sitesWithFingerprinting: number;
  firstPartyFingerprintingSites: number;
  vendors: {
    id: string;
    name: string;
    sites: number;
    firstPartySites: number;
    avoidsListByFirstPartySites: number;
  }[];
}

export interface Report {
  schema: string;
  generatedAt: string;
  /** The detectors this report's findings come from; `run` names those installed at crawl time. */
  detectorVersion: string;
  run: RunInfo;
  /**
   * Network rules of each list evaluated and ignored (unsupported options, rules that do not
   * block, rules for element hiding only, hosts-file lines, rules a `badfilter` of any list
   * cancels). The lists are evaluated as one engine.
   */
  blocklists: { file: string; rules: number; ignored: number }[];
  summary: ReportSummary;
  sites: ReportSite[];
  /** Site directories whose visit record could not be read, with the error. */
  unreadable?: { dir: string; error: string }[];
}

interface LoadedSite {
  key: string;
  record: SiteRecord;
  events: PageEvent[];
  scripts: ScriptRecord[];
  pageUrl: string;
  findings: Finding[];
}

export async function buildReport(store: RunStore): Promise<Report> {
  const run = await store.readJson<RunInfo>('run.json');
  const vendors = new VendorMatcher(validateVendorRules(await store.readJson(run.vendors)));
  // All lists as one engine, the way a content blocker loads them.
  const sources = await Promise.all(
    run.blocklists.map(async (b) => ({
      name: b.file,
      text: await readFile(store.path(b.file), 'utf8'),
    })),
  );
  const blocklist = sources.length > 0 ? new Blocklist(sources) : undefined;

  // Each site's evidence is the site's to shape, so a failure while reading or analysing it is
  // that site's alone: it gets an error entry and every other site is reported as usual.
  const sites: LoadedSite[] = [];
  const failed: ReportSite[] = [];
  const unreadable: { dir: string; error: string }[] = [];
  for (const key of await store.siteKeys()) {
    if (!(await store.exists(store.sitePath(key, 'site.json')))) continue;
    let record: SiteRecord;
    try {
      record = await store.readJson<SiteRecord>(store.sitePath(key, 'site.json'));
    } catch (error) {
      unreadable.push({ dir: `sites/${key}`, error: errorText(error) });
      continue;
    }
    try {
      sites.push(await loadSite(store, key, record));
    } catch (error) {
      failed.push(failedSite(key, record, error));
    }
  }

  // Vendors by location or code first, then by identical bytes anywhere in the run.
  const byHash = new Map<string, VendorMatch>();
  const codeCache = new Map<string, VendorMatch | undefined>();
  const codeMatch = async (sha256: string | undefined): Promise<VendorMatch | undefined> => {
    if (!sha256 || !vendors.rules.some((r) => r.codeIncludes)) return undefined;
    if (!codeCache.has(sha256)) {
      const code = await store.readBlob(sha256).then(
        (b) => b.toString('utf8'),
        () => '',
      );
      codeCache.set(sha256, vendors.byCode(code));
    }
    return codeCache.get(sha256);
  };
  // The vendors' own copies seen anywhere in the run: scripts served from a host the vendor rule
  // names, to a page of another site. A URL-pattern match can be any site's own copy.
  const vendorUrls = new Map<string, Set<string>>();
  const usable: LoadedSite[] = [];
  for (const site of sites) {
    try {
      // Collected per site first, so a site that fails adds nothing.
      const found: [string, string][] = [];
      const hashes: [string, VendorMatch][] = [];
      for (const script of site.scripts) {
        if (!script.sha256 || script.type !== 'script') continue;
        const located = vendors.byLocation(script.url);
        if (located?.matchedBy === 'host' && !sameSite(script.url, site.pageUrl)) {
          found.push([located.id, script.url]);
        }
        const match = located ?? (await codeMatch(script.sha256));
        if (match) hashes.push([script.sha256, match]);
      }
      for (const [id, url] of found) {
        const urls = vendorUrls.get(id) ?? new Set<string>();
        urls.add(url);
        vendorUrls.set(id, urls);
      }
      for (const [sha256, match] of hashes) if (!byHash.has(sha256)) byHash.set(sha256, match);
      usable.push(site);
    } catch (error) {
      failed.push(failedSite(site.key, site.record, error));
    }
  }

  const reportSites: ReportSite[] = [...failed];
  for (const site of usable) {
    let assembled: ReportSite;
    try {
      assembled = await assembleSite(site, {
        store,
        vendors,
        blocklist,
        byHash,
        vendorUrls,
        codeMatch,
      });
    } catch (error) {
      reportSites.push(failedSite(site.key, site.record, error));
      continue;
    }
    await store.writeJson(store.sitePath(site.key, 'findings.json'), assembled.findings);
    reportSites.push(assembled);
  }

  const report: Report = {
    schema: REPORT_SCHEMA,
    generatedAt: new Date().toISOString(),
    detectorVersion: DETECTOR_VERSION,
    run,
    blocklists: (blocklist?.sources ?? []).map((b) => ({
      file: b.name,
      rules: b.rules,
      ignored: b.ignored,
    })),
    summary: summarize(reportSites),
    sites: reportSites.sort((a, b) => a.rank - b.rank || compare(a.domain, b.domain)),
  };
  if (unreadable.length > 0) report.unreadable = unreadable;
  await store.writeJson('report.json', report);
  await store.writeText('report.md', renderMarkdown(report));
  return report;
}

/** A site's stored evidence and the detectors' findings from it. */
async function loadSite(store: RunStore, key: string, record: SiteRecord): Promise<LoadedSite> {
  // A discarded visit contributes its record and nothing else. Its evidence is not written, and
  // if files of one are there all the same (an older run, files put back by hand), they are not
  // read: nothing of a page robots.txt disallows reaches a finding, a vendor or a total.
  const usable = record.discarded !== true;
  const events = usable
    ? await store.readJsonl<PageEvent>(store.sitePath(key, 'events.jsonl'))
    : [];
  const scripts =
    usable && (await store.exists(store.sitePath(key, 'scripts.json')))
      ? await store.readJson<ScriptRecord[]>(store.sitePath(key, 'scripts.json'))
      : [];
  if (!Array.isArray(scripts)) throw new Error('scripts.json is not a list');
  const pageUrl =
    record.finalUrl && /^https?:/.test(record.finalUrl) ? record.finalUrl : record.url;
  return { key, record, events, scripts, pageUrl, findings: analyze({ pageUrl, events }) };
}

/** The entry of a site whose evidence could not be analysed: its record, and why. */
function failedSite(key: string, record: SiteRecord, error: unknown): ReportSite {
  const dir = `sites/${key}`;
  const site: ReportSite = {
    rank: record.rank,
    domain: record.domain,
    url: record.url,
    status: record.status,
    techniques: [],
    vendors: [],
    firstPartyFingerprinting: false,
    findings: [],
    blockedLocalRequests: Array.isArray(record.blockedRequests) ? record.blockedRequests.length : 0,
    robots: record.robots,
    reportError: errorText(error),
    evidence: {
      dir,
      site: `${dir}/site.json`,
      events: `${dir}/events.jsonl`,
      scripts: `${dir}/scripts.json`,
      har: `${dir}/network.har`,
    },
  };
  if (record.finalUrl) site.finalUrl = record.finalUrl;
  if (record.httpStatus !== undefined) site.httpStatus = record.httpStatus;
  if (record.error) site.error = record.error;
  if (record.discarded) site.discarded = true;
  return site;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (message.split('\n')[0] ?? '').slice(0, 300) || 'unknown error';
}

interface AssembleContext {
  store: RunStore;
  vendors: VendorMatcher;
  /** Every list of the run as one engine; undefined when the run has none. */
  blocklist: Blocklist | undefined;
  byHash: ReadonlyMap<string, VendorMatch>;
  vendorUrls: ReadonlyMap<string, ReadonlySet<string>>;
  codeMatch: (sha256: string | undefined) => Promise<VendorMatch | undefined>;
}

async function assembleSite(site: LoadedSite, ctx: AssembleContext): Promise<ReportSite> {
  const { record } = site;
  const placements = new Placements(record);
  const scriptIndex = new Map<string, ScriptRecord>();
  for (const script of site.scripts) {
    scriptIndex.set(script.url, script);
    scriptIndex.set(withoutFragment(script.url), script);
  }

  const uncheckedCnames = new Set(stringList(ownValue(record, 'cnamesUncheckedHosts')) ?? []);
  // Scripts are classified against the top-level page that held the document they ran in
  // (review finding radar-r4-2); without one, against the page the target led to. Runs without
  // frame records keep the page the visit ended on.
  const fallbackPage = placements.recorded ? (placements.landingUrl ?? record.url) : site.pageUrl;
  const findings: ReportFinding[] = [];
  for (const finding of site.findings) {
    const scripts: ReportScript[] = [];
    for (const evidence of finding.scripts) {
      for (const group of scriptGroups(finding, evidence, site, placements)) {
        const page = group.placement?.pageUrl ?? fallbackPage;
        scripts.push(
          await reportScript(evidence, group, site, page, scriptIndex, uncheckedCnames, ctx),
        );
      }
    }
    findings.push({
      id: finding.id,
      technique: finding.technique,
      severity: finding.severity,
      confidence: finding.confidence,
      facts: finding.facts,
      count: finding.count,
      eventLines: finding.evidence.map((index) => index + 1),
      scripts,
    });
  }

  const fingerprinting = findings.filter(
    (f) => f.confidence !== 'low' && f.technique !== 'local-network',
  );
  const vendors = new Map<string, ReportVendor>();
  for (const finding of fingerprinting) {
    for (const script of finding.scripts) {
      if (!script.vendor) continue;
      const entry = vendors.get(script.vendor.id) ?? {
        id: script.vendor.id,
        name: script.vendor.name,
        matchedBy: [],
        servings: [],
        avoidsListByFirstParty: null,
      };
      if (!entry.matchedBy.includes(script.vendor.matchedBy))
        entry.matchedBy.push(script.vendor.matchedBy);
      if (!entry.servings.includes(script.serving)) entry.servings.push(script.serving);
      const avoids = script.blocklist?.avoidsListByFirstParty ?? null;
      if (avoids === true || (avoids === false && entry.avoidsListByFirstParty === null)) {
        entry.avoidsListByFirstParty = avoids;
      }
      vendors.set(entry.id, entry);
    }
  }

  const dir = `sites/${site.key}`;
  const result: ReportSite = {
    rank: record.rank,
    domain: record.domain,
    url: record.url,
    status: record.status,
    techniques: observedTechniques(site.findings),
    vendors: [...vendors.values()]
      .map((v) => ({ ...v, matchedBy: v.matchedBy.sort(), servings: v.servings.sort() }))
      .sort((a, b) => compare(a.id, b.id)),
    firstPartyFingerprinting: fingerprinting.some((f) =>
      f.scripts.some((s) => FIRST_PARTY_SERVINGS.includes(s.serving)),
    ),
    findings,
    blockedLocalRequests: record.blockedRequests.length,
    robots: record.robots,
    evidence: {
      dir,
      site: `${dir}/site.json`,
      events: `${dir}/events.jsonl`,
      scripts: `${dir}/scripts.json`,
      har: `${dir}/network.har`,
    },
  };
  if (record.finalUrl) result.finalUrl = record.finalUrl;
  if (record.httpStatus !== undefined) result.httpStatus = record.httpStatus;
  if (record.error) result.error = record.error;
  if (record.discarded) result.discarded = true;
  return result;
}

/** Calls of one script URL in one finding from documents placed alike (review finding radar-r3-3). */
interface ScriptGroup {
  /** Where those documents are; undefined for runs recorded before frames were. */
  placement: DocumentPlacement | undefined;
  calls: number;
  line?: number;
  col?: number;
  /** Every call came from a document whose URL Radar saw and that is the script's URL. */
  seenInline: boolean;
}

/** Groups that tell placements apart in the report: the site's own documents are one. */
function groupKey(placement: DocumentPlacement | undefined): string {
  if (!placement) return '';
  return placement.serving === 'inline'
    ? 'inline'
    : `${placement.serving} ${placement.documentUrl ?? ''}`;
}

/**
 * The calls of `evidence` split by where the documents that made them are, read from the
 * finding's own evidence events rather than from every document that ran code under the same URL
 * (every srcdoc frame's inline code is `about:srcdoc`). Calls beyond the finding's evidence lines
 * go with the documents of every event under that URL when those are all placed alike, and are
 * `unknown-document` otherwise.
 */
function scriptGroups(
  finding: Finding,
  evidence: ScriptEvidence,
  site: LoadedSite,
  placements: Placements,
): ScriptGroup[] {
  const position = {
    ...(evidence.line !== undefined ? { line: evidence.line } : {}),
    ...(evidence.col !== undefined ? { col: evidence.col } : {}),
  };
  if (!placements.recorded) {
    return [{ placement: undefined, calls: evidence.calls, ...position, seenInline: false }];
  }
  const seenAs = (placement: DocumentPlacement) =>
    placement.url !== undefined && withoutFragment(placement.url) === withoutFragment(evidence.url);
  const groups = new Map<string, ScriptGroup>();
  let covered = 0;
  for (const index of finding.evidence) {
    const event = site.events[index];
    if (!event || event.script?.url !== evidence.url) continue;
    covered += 1;
    const placement = placements.of(event.doc.id);
    const key = groupKey(placement);
    const group = groups.get(key);
    if (group) {
      group.calls += 1;
      group.seenInline &&= seenAs(placement);
    } else {
      const line = event.script?.line;
      const col = event.script?.col;
      groups.set(key, {
        placement,
        calls: 1,
        ...(typeof line === 'number' ? { line } : {}),
        ...(typeof col === 'number' ? { col } : {}),
        seenInline: seenAs(placement),
      });
    }
  }
  const rest = evidence.calls - covered;
  if (rest > 0) {
    const candidates = new Map<string, DocumentPlacement>();
    let allSeen = true;
    for (const event of site.events) {
      if (event.script?.url !== evidence.url) continue;
      const placement = placements.of(event.doc.id);
      candidates.set(groupKey(placement), placement);
      allSeen &&= seenAs(placement);
    }
    const only = candidates.size === 1 ? [...candidates.values()][0] : undefined;
    const placement = only ?? UNKNOWN_PLACEMENT;
    const key = groupKey(placement);
    const group = groups.get(key) ?? { placement, calls: 0, ...position, seenInline: allSeen };
    group.calls += rest;
    group.seenInline &&= allSeen;
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** One entry of a finding's script list: a script URL as placed for one group of its calls. */
async function reportScript(
  evidence: ScriptEvidence,
  group: ScriptGroup,
  site: LoadedSite,
  pageUrl: string,
  scriptIndex: ReadonlyMap<string, ScriptRecord>,
  uncheckedCnames: ReadonlySet<string>,
  ctx: AssembleContext,
): Promise<ReportScript> {
  const { record } = site;
  const { placement } = group;
  let serving: Serving;
  let documentUrl: string | undefined;
  if (evidence.inline) {
    serving = placement?.serving ?? 'unknown-document';
    if (serving !== 'inline') documentUrl = placement?.documentUrl;
  } else {
    serving = classifyServing(evidence.url, pageUrl, record.cnames);
    // Code that ran in a document of another site, or in one Radar cannot place, is not served
    // by the site, whatever URL its stack names: any frame can name any URL.
    if (placement && placement.serving !== 'inline' && FIRST_PARTY_SERVINGS.includes(serving)) {
      serving = placement.serving;
      documentUrl = placement.documentUrl;
    }
  }
  const script: ReportScript = {
    url: evidence.url,
    inline: evidence.inline,
    calls: group.calls,
    serving,
  };
  if (documentUrl) script.documentUrl = documentUrl;
  if (group.line !== undefined) script.line = group.line;
  if (group.col !== undefined) script.col = group.col;
  // Inline code is known by the bytes of its document only when Radar saw that document's URL.
  const stored =
    evidence.inline && placement && !group.seenInline
      ? undefined
      : (scriptIndex.get(evidence.url) ?? scriptIndex.get(withoutFragment(evidence.url)));
  if (stored?.sha256) script.sha256 = stored.sha256;
  if (stored?.bytes !== undefined) script.bytes = stored.bytes;
  const host = hostname(evidence.url);
  const chain = host ? cnameChain(record.cnames, host) : [];
  const cname = chain.length > 0 ? [...chain] : undefined;
  if (cname && serving === 'cname-cloaked') script.cname = cname;
  if (serving === 'first-party-subdomain' && host && uncheckedCnames.has(host)) {
    script.cnameUnknown = true;
  }
  // Code inline in the site's own documents (or in one Radar cannot attribute) is known only by
  // its content; code inline in another site's frame or page also by that document's location.
  const location = script.documentUrl ?? evidence.url;
  const vendor =
    serving === 'inline' || serving === 'unknown-document'
      ? await ctx.codeMatch(stored?.sha256)
      : (ctx.vendors.byLocation(location) ??
        (cname
          ? cname.map((c) => ctx.vendors.byLocation(`https://${c}/`)).find(Boolean)
          : undefined) ??
        (await ctx.codeMatch(stored?.sha256)) ??
        sameBytes(stored?.sha256, ctx.byHash));
  if (vendor) script.vendor = vendor;
  if (ctx.blocklist) {
    script.blocklist = blocklistFacts(location, pageUrl, serving, vendor, ctx);
  }
  return script;
}

function sameBytes(
  sha256: string | undefined,
  byHash: ReadonlyMap<string, VendorMatch>,
): VendorMatch | undefined {
  const match = sha256 ? byHash.get(sha256) : undefined;
  return match ? { id: match.id, name: match.name, matchedBy: 'same-bytes' } : undefined;
}

function blocklistFacts(
  url: string,
  pageUrl: string,
  serving: Serving,
  vendor: VendorMatch | undefined,
  ctx: AssembleContext,
): BlocklistFacts {
  // A blocker sees inline code only as part of its document: the page itself, or a frame request.
  // Another site's top-level page and documents Radar cannot attribute are not checked.
  const type: RequestType | undefined =
    serving === 'third-party-frame'
      ? 'subdocument'
      : serving === 'inline' || serving === 'third-party-page' || serving === 'unknown-document'
        ? undefined
        : 'script';
  const decision = type ? ctx.blocklist?.match(url, pageUrl, type) : undefined;
  const served = decision?.blocked ? decision : undefined;
  // The vendor's own copies seen in the run, else its rule hosts.
  const observed = vendor ? [...(ctx.vendorUrls.get(vendor.id) ?? [])] : [];
  const own =
    observed.length > 0
      ? observed
      : (vendor ? ctx.vendors.vendorHosts(vendor.id) : []).map((host) => `https://${host}/`);
  const vendorHostListed =
    own.length === 0
      ? null
      : own.some((ownUrl) => ctx.blocklist?.matchScript(ownUrl, pageUrl).blocked === true);
  const firstParty = FIRST_PARTY_SERVINGS.includes(serving);
  const facts: BlocklistFacts = {
    servedUrlListed: type ? served !== undefined : null,
    vendorHostListed,
    avoidsListByFirstParty: !firstParty
      ? false
      : served
        ? false
        : vendorHostListed === null
          ? null
          : vendorHostListed,
  };
  if (served?.rule) facts.rule = served.rule;
  return facts;
}

function summarize(sites: readonly ReportSite[]): ReportSummary {
  const statuses: Partial<Record<SiteStatus, number>> = {};
  const techniques = Object.fromEntries(TECHNIQUES.map((t) => [t, 0])) as Record<Technique, number>;
  const vendors = new Map<string, ReportSummary['vendors'][number]>();
  for (const site of sites) {
    statuses[site.status] = (statuses[site.status] ?? 0) + 1;
    for (const technique of site.techniques) techniques[technique] += 1;
    for (const vendor of site.vendors) {
      const entry = vendors.get(vendor.id) ?? {
        id: vendor.id,
        name: vendor.name,
        sites: 0,
        firstPartySites: 0,
        avoidsListByFirstPartySites: 0,
      };
      entry.sites += 1;
      if (vendor.servings.some((s) => FIRST_PARTY_SERVINGS.includes(s))) entry.firstPartySites += 1;
      if (vendor.avoidsListByFirstParty === true) entry.avoidsListByFirstPartySites += 1;
      vendors.set(vendor.id, entry);
    }
  }
  return {
    sites: sites.length,
    completed: sites.filter(
      (s) => (s.status === 'ok' || s.status === 'http-error') && s.reportError === undefined,
    ).length,
    reportErrors: sites.filter((s) => s.reportError !== undefined).length,
    statuses,
    techniques,
    sitesWithFingerprinting: sites.filter((s) => s.techniques.some((t) => t !== 'local-network'))
      .length,
    firstPartyFingerprintingSites: sites.filter((s) => s.firstPartyFingerprinting).length,
    vendors: [...vendors.values()].sort((a, b) => b.sites - a.sites || compare(a.id, b.id)),
  };
}

/** `object[key]` if it is the object's own property: some keys come from pages. */
function ownValue(object: object | undefined, key: string): unknown {
  return object !== undefined && object !== null && Object.hasOwn(object, key)
    ? (object as Record<string, unknown>)[key]
    : undefined;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === 'string') ? value : undefined;
}

function withoutFragment(url: string): string {
  const hash = url.indexOf('#');
  return hash === -1 ? url : url.slice(0, hash);
}

function hostname(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
