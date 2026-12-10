/**
 * Where a fingerprinting script was served from, relative to the visited site:
 *
 * - `inline`: inside the HTML of one of the site's own documents (its page, or a frame of the site
 *   in it), or created from it by eval;
 * - `first-party`: the page's own host;
 * - `first-party-subdomain`: another host of the same site (eTLD+1);
 * - `cname-cloaked`: a same-site host whose DNS CNAME chain points to another site;
 * - `third-party`: another site;
 * - `third-party-frame`: inside the HTML of a frame from another site (a captcha, payment or ad
 *   widget), including documents such a frame created (srcdoc, about:blank, data:, blob:). That
 *   site served the code, not the page's;
 * - `third-party-page`: inside the HTML of a top-level page of another site (a popup, or a page
 *   the visit navigated to later), or of a frame inside such a page;
 * - `unknown-document`: inside a document whose site Radar cannot tell (placement.ts), such as a
 *   popup its opener wrote, or any inline code of a run recorded before Radar kept the frames.
 *   Not counted as the site's own.
 *
 * Content blockers that work from host lists usually skip first-party requests; how often vendor
 * scripts are served first-party is one of Radar's measurements (Luo et al., IMC 2025, found it
 * for about half of canvas fingerprinting scripts).
 */

import { Resolver } from 'node:dns/promises';
import { sameSite, siteOf } from '@nunchi/extension/core';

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

export type InlineServing = Extract<
  Serving,
  'inline' | 'third-party-frame' | 'third-party-page' | 'unknown-document'
>;

/** URLs of frames are stored up to this length (frames.ts). */
export const MAX_URL_LENGTH = 2048;
/** An http(s) URL whose host part ends: what follows the scheme, then a delimiter. */
const COMPLETE_HOST = /^https?:[/\\]*[^/\\?#]+[/\\?#]/i;

/**
 * The URL a document can be attributed to by its own URL: http(s), without credentials, or a
 * blob:'s origin. A URL that was cut before its host ended names no one: credentials come first
 * and can be as long as a page likes, so what is left of `http://shop.example:000…@ads.example/`
 * would name a host the page chose (review finding radar-r4-1).
 */
export function attributableUrl(url: string): string | undefined {
  if (/^https?:/i.test(url)) {
    if (url.length >= MAX_URL_LENGTH && !COMPLETE_HOST.test(url)) return undefined;
    return withoutCredentials(url);
  }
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

/** An http(s) URL without its user name and password; anything else as it is. */
export function withoutCredentials(url: string): string {
  if (!/^https?:/i.test(url) || !url.includes('@')) return url;
  try {
    const parsed = new URL(url);
    if (parsed.username === '' && parsed.password === '') return url;
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch {
    return url;
  }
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
