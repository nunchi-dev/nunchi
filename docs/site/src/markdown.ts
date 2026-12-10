/**
 * Markdown to HTML with GitHub-flavoured Markdown, heading anchors and link rewriting: links to
 * sibling pages (`radar.md`) become `.html`; repository paths (`/docs/adr/…`, `/radar/…`) point at
 * GitHub, so the site works when served on its own.
 */

import { Marked, type Tokens } from 'marked';

export const REPOSITORY_BLOB = 'https://github.com/nunchi-dev/nunchi/blob/main';
export const REPOSITORY_TREE = 'https://github.com/nunchi-dev/nunchi/tree/main';

export function rewriteHref(href: string): string {
  const page = /^([\w-]+)\.md(#.*)?$/.exec(href);
  if (page) return `${page[1]}.html${page[2] ?? ''}`;
  if (href.startsWith('/')) {
    // Repository path: files open as blobs, directories (trailing slash) as trees.
    return href.endsWith('/') ? `${REPOSITORY_TREE}${href}` : `${REPOSITORY_BLOB}${href}`;
  }
  return href;
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/<[^>]*>/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

export interface RenderedMarkdown {
  html: string;
  /** Text of the first level-1 heading. */
  title: string;
}

export function renderMarkdown(markdown: string): RenderedMarkdown {
  const seen = new Map<string, number>();
  let title = '';
  const marked = new Marked({
    gfm: true,
    async: false,
    walkTokens(token) {
      if (token.type === 'link') {
        const link = token as Tokens.Link;
        link.href = rewriteHref(link.href);
      }
      if (token.type === 'heading' && (token as Tokens.Heading).depth === 1 && title === '') {
        title = (token as Tokens.Heading).text;
      }
    },
    renderer: {
      heading({ tokens, depth, text }) {
        const base = slugify(text) || 'section';
        const count = seen.get(base) ?? 0;
        seen.set(base, count + 1);
        const id = count === 0 ? base : `${base}-${count}`;
        return `<h${depth} id="${id}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
    },
  });
  const html = marked.parse(markdown, { async: false });
  if (title === '') throw new Error('every page needs a level-1 heading');
  return { html, title };
}
