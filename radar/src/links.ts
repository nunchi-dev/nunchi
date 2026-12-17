/**
 * The linked pages Radar visits besides a site's home page (`--pages`): links of the home page to
 * other pages of the same site, in the order the page lists them. The page names its links, so
 * nothing it gives is trusted: only http(s) URLs of the reached page's site are taken, without
 * user names, passwords or fragments, and not files that are not pages. Each one is then visited
 * like a home page, with its own robots.txt check, pre-flight, proxy and deadline.
 */

import { sameSite } from '@nunchi/extension/core';
import type { Page } from 'playwright';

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
 * characters, read in a world of Radar's own: the page's code cannot replace what reads them
 * (`Array.from`, the `href` getter) or make the answer large.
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
          const links = [];
          const all = document.links;
          for (let i = 0; i < all.length && i < ${MAX_LINKS_READ * 4} && links.length < ${MAX_LINKS_READ}; i += 1) {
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

/** Paths that name files, not pages: visiting them would download or show a file. */
const FILE_PATH =
  /\.(?:pdf|zip|gz|tgz|bz2|xz|7z|rar|exe|msi|dmg|pkg|apk|iso|jpe?g|png|gif|webp|avif|svg|ico|mp3|mp4|m4a|webm|mov|avi|wav|ogg|csv|xlsx?|docx?|pptx?|rss|xml|json|txt)$/i;

/**
 * Up to `max` distinct same-site page URLs from `hrefs`, other than `pageUrl` itself, in order.
 */
export function pickLinks(hrefs: unknown, pageUrl: string, max: number): string[] {
  if (!Array.isArray(hrefs) || max <= 0) return [];
  const page = withoutFragment(pageUrl);
  const picked: string[] = [];
  const seen = new Set<string>(page === undefined ? [] : [page]);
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
    url.hash = '';
    const link = url.href;
    if (seen.has(link) || !sameSite(link, pageUrl)) continue;
    seen.add(link);
    picked.push(link);
    if (picked.length >= max) break;
  }
  return picked;
}

function withoutFragment(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return undefined;
  }
}
