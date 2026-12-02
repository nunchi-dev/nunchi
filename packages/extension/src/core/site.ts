/**
 * Site (eTLD+1) helpers based on the Public Suffix List (tldts). A request is first-party when it
 * shares the page's site; host names that have no registrable domain (IP addresses, `localhost`)
 * are their own site.
 */

import { parse } from 'tldts';
import { hostOf } from './url.ts';

/** Registrable domain of a host name or URL, or the bare host when there is none. */
export function siteOf(hostOrUrl: string): string | undefined {
  const host = hostOrUrl.includes('/') ? hostOf(hostOrUrl) : hostOrUrl.toLowerCase();
  if (!host) return undefined;
  const parsed = parse(host, { allowPrivateDomains: false });
  return parsed.isIp || !parsed.domain ? host : parsed.domain;
}

export function sameSite(a: string, b: string): boolean {
  const siteA = siteOf(a);
  return siteA !== undefined && siteA === siteOf(b);
}
