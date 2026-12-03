/**
 * Where a fingerprinting script was served from, relative to the visited site:
 *
 * - `inline`: inside the HTML of one of the site's own documents (the page, a page of the site the
 *   visit passed through, or a frame of the site), or created from it by eval;
 * - `first-party`: the page's own host;
 * - `first-party-subdomain`: another host of the same site (eTLD+1);
 * - `cname-cloaked`: a same-site host whose DNS CNAME chain points to another site;
 * - `third-party`: another site;
 * - `third-party-frame`: inside the HTML of a frame from another site (a captcha, payment or ad
 *   widget), including documents such a frame created (srcdoc, about:blank, data:, blob:). That
 *   site served the code, not the page's;
 * - `third-party-page`: inside the HTML of a top-level page of another site: a popup, or a page the
 *   visit passed through on its way to the final page;
 * - `unknown-document`: inside a document whose site Radar cannot tell, such as a srcdoc or
 *   about:blank frame whose embedding frame was not recorded. Not counted as the site's own.
 *
 * Content blockers that work from host lists usually skip first-party requests; how often vendor
 * scripts are served first-party is one of Radar's measurements (Luo et al., IMC 2025, found it
 * for about half of canvas fingerprinting scripts).
 */

import { Resolver } from 'node:dns/promises';
import { type DocRef, sameSite, siteOf } from '@nunchi/extension/core';

export type Serving =
  | 'inline'
  | 'first-party'
  | 'first-party-subdomain'
  | 'cname-cloaked'
  | 'third-party'
  | 'third-party-frame'
  | 'third-party-page'
  | 'unknown-document';

export const FIRST_PARTY_SERVINGS: readonly Serving[] = [
  'inline',
  'first-party',
  'first-party-subdomain',
  'cname-cloaked',
];

/** Classifies a script that has a URL of its own (not inline code) against the page URL. */
export function classifyServing(
  scriptUrl: string,
  pageUrl: string,
  cnames: Readonly<Record<string, readonly string[]>>,
): Serving {
  let scriptHost: string;
  let pageHost: string;
  try {
    scriptHost = new URL(scriptUrl).hostname.toLowerCase();
    pageHost = new URL(pageUrl).hostname.toLowerCase();
  } catch {
    return 'third-party';
  }
  if (!sameSite(scriptUrl, pageUrl)) return 'third-party';
  if (scriptHost === pageHost) return 'first-party';
  const chain = cnameChain(cnames, scriptHost);
  const pageSite = siteOf(pageHost);
  if (chain.some((target) => siteOf(target) !== pageSite)) return 'cname-cloaked';
  return 'first-party-subdomain';
}

/**
 * The recorded CNAME chain of `host`. Host names come from script URLs, which pages choose, so
 * only the record's own entries count (`constructor` is not a host with a chain).
 */
export function cnameChain(
  cnames: Readonly<Record<string, readonly string[]>> | undefined,
  host: string,
): readonly string[] {
  if (!cnames || !Object.hasOwn(cnames, host)) return [];
  const chain: unknown = cnames[host];
  return Array.isArray(chain) && chain.every((c) => typeof c === 'string') ? chain : [];
}

/** A document inline code ran in. */
export interface InlineContext {
  doc: DocRef;
  /**
   * For a frame: the URLs of the frames that contained it when it first reported, nearest first
   * (the top-level page last). Unknown for runs made before review round 2 of Radar v0.
   */
  parents?: readonly string[];
}

export type InlineServing = Extract<
  Serving,
  'inline' | 'third-party-frame' | 'third-party-page' | 'unknown-document'
>;

export interface InlinePlacement {
  serving: InlineServing;
  /**
   * The URL the document is attributed to: its own http(s) URL, the origin a blob: URL names, or
   * for a frame without either (about:srcdoc, about:blank, data:) the nearest containing frame
   * that has one. Absent for `unknown-document`.
   */
  documentUrl?: string;
}

/** The URL a document can be attributed to by its own URL: http(s), or a blob:'s origin. */
export function attributableUrl(url: string): string | undefined {
  if (/^https?:/i.test(url)) return url;
  if (/^blob:/i.test(url)) {
    try {
      const origin = new URL(url).origin;
      return /^https?:/.test(origin) ? `${origin}/` : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** When the same inline URL ran in several documents, the placement that claims the least. */
const CLAIM_ORDER: readonly InlineServing[] = [
  'third-party-frame',
  'third-party-page',
  'unknown-document',
  'inline',
];

/**
 * Classifies inline code by the documents it ran in. `ownUrls` are the visited site's own pages:
 * the target, its redirect chain and the final page. A document of one of their sites is the
 * site's own; a frame without a URL of its own belongs to the frame that contains it (srcdoc and
 * about:blank documents share their creator's origin, and a data: document's content is chosen by
 * its embedder). A document Radar cannot attribute is never counted as the site's own. When one
 * inline URL ran in several documents (two about:srcdoc frames), the placement that claims the
 * least wins: a third-party one, else unknown, else the site's own.
 */
export function classifyInline(
  contexts: readonly InlineContext[],
  ownUrls: readonly string[],
): InlinePlacement {
  let chosen: InlinePlacement | undefined;
  for (const context of contexts) {
    const placement = placeDocument(context, ownUrls);
    if (!chosen || CLAIM_ORDER.indexOf(placement.serving) < CLAIM_ORDER.indexOf(chosen.serving)) {
      chosen = placement;
    }
  }
  return chosen ?? { serving: 'unknown-document' };
}

function placeDocument(
  { doc, parents }: InlineContext,
  ownUrls: readonly string[],
): InlinePlacement {
  const url =
    attributableUrl(doc.url) ??
    (doc.top ? undefined : (parents ?? []).map(attributableUrl).find((u) => u !== undefined));
  if (!url) return { serving: 'unknown-document' };
  if (ownUrls.some((own) => sameSite(url, own))) return { serving: 'inline', documentUrl: url };
  return { serving: doc.top ? 'third-party-page' : 'third-party-frame', documentUrl: url };
}

/** Follows CNAME records from `host`, at most five steps. Returns the chain without `host`. */
export type CnameResolver = (host: string) => Promise<string[]>;

export function systemCnameResolver(): CnameResolver {
  const resolver = new Resolver({ timeout: 3000, tries: 2 });
  return async (host) => {
    const chain: string[] = [];
    let current = host;
    for (let step = 0; step < 5; step++) {
      const next = await resolver.resolveCname(current).catch(() => [] as string[]);
      const target = next[0]?.toLowerCase().replace(/\.$/, '');
      if (!target || chain.includes(target)) break;
      chain.push(target);
      current = target;
    }
    return chain;
  };
}

/** Same-site hosts other than the page host: the ones whose CNAMEs are worth recording. */
export function sameSiteSubhosts(urls: readonly string[], pageUrl: string): string[] {
  const pageHost = new URL(pageUrl).hostname.toLowerCase();
  const hosts = new Set<string>();
  for (const url of urls) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (host !== pageHost && sameSite(url, pageUrl)) hosts.add(host);
    } catch {
      // Not a URL with a host.
    }
  }
  return [...hosts].sort();
}
