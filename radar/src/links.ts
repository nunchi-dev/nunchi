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
          const robots = [];
          const metas = document.getElementsByTagName('meta');
          for (let i = 0; i < metas.length && i < 200; i += 1) {
            const name = String(metas[i].getAttribute('name') || '').trim().toLowerCase();
            const content = String(metas[i].getAttribute('content') || '').slice(0, 1000);
            if (names.includes(name)) robots.push(content);
          }
          const links = [];
          const all = document.links;
          for (let i = 0; i < all.length && i < ${MAX_LINKS_READ * 4} && links.length < ${MAX_LINKS_READ}; i += 1) {
            if (/(^|\\s)(nofollow|ugc|sponsored)(\\s|$)/i.test(String(all[i].getAttribute('rel') || ''))) continue;
            const href = all[i].href;
            if (typeof href === 'string' && href.length <= ${MAX_LINK_LENGTH}) links.push(href);
          }
          return { robots, links };
        })()`,
        contextId: executionContextId,
        returnByValue: true,
      });
      const value = result.value as { robots?: unknown; links?: unknown } | undefined;
      const robots = Array.isArray(value?.robots) ? value.robots : [];
      if (robots.some((content) => typeof content === 'string' && directivesSayNofollow(content))) {
        return [];
      }
      return value?.links;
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

/** Robots directives that take a value of their own (`max-image-preview: none`). */
const VALUED_DIRECTIVE = /^(?:max-[a-z-]+|unavailable_after)$/i;

/**
 * Whether robots directives (a meta tag's content, a line of `X-Robots-Tag`) ask Radar not to
 * follow links: `nofollow` or `none`, apart by commas or by spaces (`noindex nofollow`), for all
 * crawlers or after Radar's name (`nunchiradar: nofollow`). A crawler's name applies to the
 * directives after it, up to the next name, so `otherbot: nofollow` asks nothing of Radar. The value
 * of a directive that takes one (`max-image-preview: none`) is not a directive.
 */
export function directivesSayNofollow(directives: string): boolean {
  const ours = CRAWLER_TOKEN.toLowerCase();
  let agent: string | undefined;
  for (const token of directives.replace(/\s*:\s*/g, ':').split(/[\s,]+/)) {
    let directive = token;
    const named = /^([A-Za-z][\w-]*):(.*)$/.exec(token);
    if (named) {
      const name = (named[1] ?? '').toLowerCase();
      if (VALUED_DIRECTIVE.test(name)) continue;
      agent = name;
      directive = named[2] ?? '';
    }
    if ((agent === undefined || agent === ours) && /^(?:nofollow|none)$/i.test(directive)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether an `X-Robots-Tag` header value asks crawlers not to follow the page's links, for all of
 * them or for Radar (`NunchiRadar: nofollow`); each line of the header is read on its own.
 */
export function headerSaysNofollow(value: string | undefined): boolean {
  if (value === undefined) return false;
  return value.split('\n').some((line) => directivesSayNofollow(line));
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
  /(?:^|[^a-z])(?:log[-_]?out|log[-_]?off|sign[-_]?out|sign[-_]?off|log[-_]?in|sign[-_]?in|sign[-_]?up|register|registration|password|reset|delete|destroy|remove|unsubscribe|cart|checkout|basket)s?(?:[^a-z]|$)/i;

/**
 * Whether a link's path or query names an account or shopping action. Words run together in
 * camel case (`deleteAccount`) are split first, so each is a word of its own.
 */
export function namesAction(pathAndQuery: string): boolean {
  return ACTION_WORDS.test(pathAndQuery.replace(/([a-z0-9])([A-Z])/g, '$1-$2'));
}

/**
 * Query parameters that only say where a visitor came from or which session they are in: the same
 * page with or without them.
 */
const TRACKING_PARAM =
  /^(?:utm_[a-z_]*|gclid|fbclid|msclkid|ref|sid|sessionid|session_id|phpsessid|jsessionid)$/i;

/**
 * The page a URL shows, without its scheme or fragment, and with `/index.html` as `/`. The query
 * is left out, except at the site's root (`/?p=2`, `/index.php?page=about`), where it often names
 * the page; parameters that only track where a visitor came from are left out there too.
 */
function pageKey(url: URL): string {
  const path = url.pathname.replace(/\/index\.(?:html?|php|aspx?|jsp)$/i, '/');
  if (path !== '/') return `${url.hostname}${path}`;
  const params = [...url.searchParams].filter(([name]) => !TRACKING_PARAM.test(name));
  params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const query = new URLSearchParams(params).toString();
  return `${url.hostname}/${query === '' ? '' : `?${query}`}`;
}

/**
 * Up to `max` same-site page URLs from `hrefs`, in order: one per page (`pageKey`), and not
 * `pageUrl`'s page itself.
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
    if (namesAction(safeDecode(`${url.pathname}${url.search}`))) continue;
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
