/**
 * The linked pages Radar visits besides a site's home page (`--pages`): links of the home page to
 * other pages of the same site, in the order the page lists them. The page names its links, so
 * nothing it gives is trusted: only http(s) URLs of the reached page's site are taken, without
 * user names, passwords or fragments, and not files that are not pages. Links the site asks
 * crawlers not to follow (`rel="nofollow"`, a `nofollow` robots meta tag or `X-Robots-Tag`) are
 * not taken, and neither are links that look like they act on an account or a cart. Each one is
 * then visited like a home page, with its own robots.txt check, pre-flight, proxy and deadline,
 * and only as long as it stays on the site (visit.ts).
 */

import { sameSite } from '@nunchi/extension/core';
import type { Page } from 'playwright';
import { CRAWLER_TOKEN } from './version.ts';

/** Links read from a page at most; a page can list any number. */
export const MAX_LINKS_READ = 2000;
/** Characters of a link Radar takes; a longer one is not a page to visit. */
export const MAX_LINK_LENGTH = 2048;
/** Pages per site, the home page included, that `--pages` may ask for. */
export const MAX_PAGES = 10;

/** Time to read a page's links; a page busy in its own code gets none read. */
const READ_TIMEOUT_MS = 5000;

/**
 * The `href` of the main document's links, at most `MAX_LINKS_READ` of up to `MAX_LINK_LENGTH`
 * characters, read in a world of Radar's own: the page's code cannot replace the functions that
 * read them (`Array.from`, the `href` getter) or make the answer large; what the links are is the
 * page's to say, as with any crawler. Links marked `nofollow`, `ugc` or `sponsored` are left out,
 * and none are read from a page whose robots meta tag (for all crawlers or for Radar) says
 * `nofollow` or `none`.
 */
export async function readLinks(page: Page): Promise<unknown> {
  const session = await page.context().newCDPSession(page);
  let timer: NodeJS.Timeout | undefined;
  try {
    const read = (async () => {
      const { frameTree } = await session.send('Page.getFrameTree');
      const { executionContextId } = await session.send('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id,
        worldName: 'radar-links',
      });
      const { result } = await session.send('Runtime.evaluate', {
        expression: `(() => {
          const names = ['robots', ${JSON.stringify(CRAWLER_TOKEN.toLowerCase())}];
          const metas = document.getElementsByTagName('meta');
          for (let i = 0; i < metas.length && i < 200; i += 1) {
            const name = String(metas[i].getAttribute('name') || '').trim().toLowerCase();
            const content = String(metas[i].getAttribute('content') || '');
            if (names.includes(name) && ${NOFOLLOW_DIRECTIVE}.test(content)) return [];
          }
          const links = [];
          const all = document.links;
          for (let i = 0; i < all.length && i < ${MAX_LINKS_READ * 4} && links.length < ${MAX_LINKS_READ}; i += 1) {
            if (/(^|\\s)(nofollow|ugc|sponsored)(\\s|$)/i.test(String(all[i].getAttribute('rel') || ''))) continue;
            const href = all[i].href;
            if (typeof href === 'string' && href.length <= ${MAX_LINK_LENGTH}) links.push(href);
          }
          return links;
        })()`,
        contextId: executionContextId,
        returnByValue: true,
      });
      return result.value as unknown;
    })();
    const late = new Promise<unknown>((resolve) => {
      timer = setTimeout(() => resolve([]), READ_TIMEOUT_MS);
    });
    return await Promise.race([read, late]);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    await session.detach().catch(() => undefined);
  }
}

/** A robots directive (meta tag or `X-Robots-Tag`) that asks crawlers not to follow links. */
const NOFOLLOW_DIRECTIVE = /(^|[\s,:])(nofollow|none)([\s,]|$)/i;

/**
 * Whether an `X-Robots-Tag` header value asks crawlers not to follow the page's links, for all of
 * them or for Radar (`NunchiRadar: nofollow`). A line for another crawler (`otherbot: nofollow`)
 * does not count; directives that take a value themselves (`max-snippet: 20`) are not crawlers.
 */
export function headerSaysNofollow(value: string | undefined): boolean {
  if (value === undefined) return false;
  for (const line of value.split('\n')) {
    const named = /^\s*([A-Za-z][\w-]*)\s*:/.exec(line);
    const agent = named?.[1]?.toLowerCase();
    const forOther =
      agent !== undefined &&
      agent !== CRAWLER_TOKEN.toLowerCase() &&
      !/^(?:max-[a-z-]+|unavailable_after)$/.test(agent);
    if (!forOther && NOFOLLOW_DIRECTIVE.test(line)) return true;
  }
  return false;
}

/** Paths that name files, not pages: visiting them would download or show a file. */
const FILE_PATH =
  /\.(?:pdf|zip|gz|tgz|bz2|xz|7z|rar|exe|msi|dmg|pkg|apk|iso|jpe?g|png|gif|webp|avif|svg|ico|mp3|mp4|m4a|webm|mov|avi|wav|ogg|csv|xlsx?|docx?|pptx?|rss|xml|json|txt)$/i;

/**
 * Words in a link's path or query that mark a page that acts on an account, a session or a cart,
 * or a sign-in form: a crawler that follows such a link (a GET that logs out, deletes, adds to a
 * cart) may change something, and such pages are not what a site shows its visitors.
 */
const ACTION_WORDS =
  /(?:^|[^a-z])(?:log-?out|log-?off|sign-?out|log-?in|sign-?in|sign-?up|register|registration|password|reset|delete|remove|unsubscribe|cart|checkout|basket)(?:[^a-z]|$)/i;

/** The page a URL shows, without its scheme, query or fragment, and with `/index.html` as `/`. */
function pageKey(url: URL): string {
  const path = url.pathname.replace(/\/index\.(?:html?|php|aspx?|jsp)$/i, '/');
  return `${url.hostname}${path}`;
}

/**
 * Up to `max` same-site page URLs from `hrefs`, in order: one per page (scheme and query apart),
 * and not `pageUrl`'s page itself.
 */
export function pickLinks(hrefs: unknown, pageUrl: string, max: number): string[] {
  if (!Array.isArray(hrefs) || max <= 0) return [];
  const picked: string[] = [];
  const seen = new Set<string>();
  try {
    seen.add(pageKey(new URL(pageUrl)));
  } catch {
    return [];
  }
  for (const href of hrefs.slice(0, MAX_LINKS_READ)) {
    if (typeof href !== 'string' || href.length > MAX_LINK_LENGTH) continue;
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    if (url.username !== '' || url.password !== '') continue;
    if (FILE_PATH.test(url.pathname)) continue;
    if (ACTION_WORDS.test(safeDecode(`${url.pathname}${url.search}`))) continue;
    url.hash = '';
    const link = url.href;
    const key = pageKey(url);
    if (seen.has(key) || !sameSite(link, pageUrl)) continue;
    seen.add(key);
    picked.push(link);
    if (picked.length >= max) break;
  }
  return picked;
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
