/**
 * Site (eTLD+1) helpers based on the Public Suffix List (tldts), its private section included, as
 * browsers tell sites apart: two customers of one host (`a.github.io` and `b.github.io`) are two
 * sites (review finding radar-2). A request is first-party when it shares the page's site; host
 * names that have no registrable domain (IP addresses, `localhost`) are their own site.
 */

import { parse } from 'tldts';
import { hostOf } from './url.ts';

/**
 * Documents that take their origin from the document that made them: whose code runs in them is
 * told by that origin, which the observer does not record and the extension's background adds from
 * the browser (`DocRef.origin`).
 */
const INHERITS_ORIGIN = /^about:(?:blank|srcdoc)(?:[?#]|$)/i;

/** Whether a document at `url` takes its origin from the one that made it. */
export function inheritsOrigin(url: string): boolean {
  return INHERITS_ORIGIN.test(url);
}

/**
 * Registrable domain of a host name or URL, or the bare host when there is none. A `blob:` URL has
 * the site of the origin that created it.
 */
export function siteOf(hostOrUrl: string): string | undefined {
  return registrable(hostOrUrl, true);
}

/**
 * The registrable domain of a host name or URL by the ICANN section of the list alone:
 * `github.io` for `a.github.io`. Coarser than `siteOf`, for what leaves the device: the name of
 * one customer of a shared host (a home server, a personal page) can identify a person.
 */
export function coarseSiteOf(hostOrUrl: string): string | undefined {
  return registrable(hostOrUrl, false);
}

function registrable(hostOrUrl: string, allowPrivateDomains: boolean): string | undefined {
  if (/^blob:/i.test(hostOrUrl)) {
    return registrable(hostOrUrl.slice('blob:'.length), allowPrivateDomains);
  }
  const host = hostOrUrl.includes('/') ? hostOf(hostOrUrl) : hostOrUrl.toLowerCase();
  if (!host) return undefined;
  const parsed = parse(host, { allowPrivateDomains });
  return parsed.isIp || !parsed.domain ? host : parsed.domain;
}

export function sameSite(a: string, b: string): boolean {
  const siteA = siteOf(a);
  return siteA !== undefined && siteA === siteOf(b);
}

/**
 * Whether code at `scriptUrl` (a script or a document with inline code) is the page's own. Code in
 * an `about:blank` or `about:srcdoc` document is the page's when `origin`, that document's origin,
 * is of the page's site; a third-party frame's blank child is that frame's, and an opaque origin
 * (`null`, a sandboxed frame) is nobody's that can be told. Without an origin (pages stored before
 * documents carried one, or a consumer that does not know it) it still counts as the page's.
 */
export function ownScript(scriptUrl: string, pageUrl: string, origin?: string): boolean {
  if (INHERITS_ORIGIN.test(scriptUrl)) {
    return origin === undefined || (isTupleOrigin(origin) && sameSite(origin, pageUrl));
  }
  return sameSite(scriptUrl, pageUrl);
}

/** A serialized origin with a host (`https://a.example:8443`), not `null`. */
export function isTupleOrigin(origin: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]+$/i.test(origin);
}
