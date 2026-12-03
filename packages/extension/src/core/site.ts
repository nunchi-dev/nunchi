/**
 * Site (eTLD+1) helpers based on the Public Suffix List (tldts). A request is first-party when it
 * shares the page's site; host names that have no registrable domain (IP addresses, `localhost`)
 * are their own site.
 */

import { parse } from 'tldts';
import { hostOf } from './url.ts';

/**
 * Documents that take their origin from the document that made them. The observer does not record
 * origins, so code in them counts as the page's own: a frame the page or one of its scripts filled.
 */
const INHERITS_ORIGIN = /^about:(?:blank|srcdoc)(?:[?#]|$)/i;

/**
 * Registrable domain of a host name or URL, or the bare host when there is none. A `blob:` URL has
 * the site of the origin that created it.
 */
export function siteOf(hostOrUrl: string): string | undefined {
  if (/^blob:/i.test(hostOrUrl)) return siteOf(hostOrUrl.slice('blob:'.length));
  const host = hostOrUrl.includes('/') ? hostOf(hostOrUrl) : hostOrUrl.toLowerCase();
  if (!host) return undefined;
  const parsed = parse(host, { allowPrivateDomains: false });
  return parsed.isIp || !parsed.domain ? host : parsed.domain;
}

export function sameSite(a: string, b: string): boolean {
  const siteA = siteOf(a);
  return siteA !== undefined && siteA === siteOf(b);
}

/** Whether code at `scriptUrl` (a script or a document with inline code) is the page's own. */
export function ownScript(scriptUrl: string, pageUrl: string): boolean {
  return INHERITS_ORIGIN.test(scriptUrl) || sameSite(scriptUrl, pageUrl);
}
