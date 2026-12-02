/**
 * Where a fingerprinting script was served from, relative to the page:
 *
 * - `inline`: inside the HTML of the page or of a same-site frame (or created from it by eval);
 * - `first-party`: the page's own host;
 * - `first-party-subdomain`: another host of the same site (eTLD+1);
 * - `cname-cloaked`: a same-site host whose DNS CNAME chain points to another site;
 * - `third-party`: another site;
 * - `third-party-frame`: inside the HTML of a frame from another site (a captcha, payment or ad
 *   widget). That site served the code, not the page's.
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
  | 'third-party-frame';

export const FIRST_PARTY_SERVINGS: readonly Serving[] = [
  'inline',
  'first-party',
  'first-party-subdomain',
  'cname-cloaked',
];

export function classifyServing(
  scriptUrl: string,
  pageUrl: string,
  inline: boolean,
  cnames: Readonly<Record<string, readonly string[]>>,
): Serving {
  if (inline) {
    // Inline code belongs to the document it is part of, which may be a cross-site frame.
    // Documents without a host of their own (about:srcdoc, data:) are the embedding page's.
    if (!/^https?:/i.test(scriptUrl) || sameSite(scriptUrl, pageUrl)) return 'inline';
    return 'third-party-frame';
  }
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
  const chain = cnames[scriptHost] ?? [];
  const pageSite = siteOf(pageHost);
  if (chain.some((target) => siteOf(target) !== pageSite)) return 'cname-cloaked';
  return 'first-party-subdomain';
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
