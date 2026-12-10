import { existsSync } from 'node:fs';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  REPOSITORY_BLOB,
  REPOSITORY_TREE,
  renderMarkdown,
  rewriteHref,
  slugify,
} from '../src/markdown.ts';
import { buildSite, escapeHtml, LANGUAGES, PAGES } from '../src/site.ts';

const root = join(import.meta.dirname, '..');
const repository = join(root, '..', '..');
let files: Map<string, string>;

beforeAll(async () => {
  files = await buildSite(root);
});

const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1] as string);

describe('buildSite', () => {
  it('builds every page in every language, the entry page and the stylesheet', () => {
    const expected = [
      'index.html',
      'style.css',
      ...LANGUAGES.flatMap((l) => PAGES.map((p) => `${l}/${p.slug}.html`)),
    ];
    expect([...files.keys()].sort()).toEqual(expected.sort());
  });

  it('marks the language, the title and the current page', () => {
    for (const language of LANGUAGES) {
      for (const page of PAGES) {
        const html = files.get(`${language}/${page.slug}.html`) ?? '';
        expect(html).toContain(`<html lang="${language}">`);
        expect(html).toMatch(/<title>[^<]+ · Nunchi<\/title>/);
        expect(html).toContain(`<a href="${page.slug}.html" aria-current="page">`);
        for (const other of PAGES) expect(html).toContain(`href="${other.slug}.html"`);
      }
    }
  });

  it('links every page to its counterpart in the other language', () => {
    const html = files.get('en/radar.html') ?? '';
    expect(html).toContain(
      '<a class="language" href="../ko/radar.html" hreflang="ko" lang="ko">한국어</a>',
    );
    expect(files.get('ko/radar.html')).toContain('href="../en/radar.html"');
  });

  it('has no broken internal links and no links to Markdown sources', () => {
    for (const [path, html] of files) {
      if (!path.endsWith('.html')) continue;
      for (const href of hrefs(html)) {
        if (/^(https?:|mailto:|#)/.test(href)) continue;
        expect(href, `${path}: ${href}`).not.toMatch(/\.md(#|$)/);
        const target = posix.normalize(posix.join(posix.dirname(path), href.split('#')[0] ?? ''));
        expect(files.has(target), `${path} → ${href}`).toBe(true);
      }
    }
  });

  it('points repository links at files that exist', () => {
    const repositoryLinks = new Set<string>();
    for (const html of files.values()) {
      for (const href of hrefs(html)) {
        for (const prefix of [REPOSITORY_BLOB, REPOSITORY_TREE]) {
          if (href.startsWith(prefix))
            repositoryLinks.add(href.slice(prefix.length).split('#')[0] ?? '');
        }
      }
    }
    expect(repositoryLinks.size).toBeGreaterThan(10);
    for (const path of repositoryLinks) expect(existsSync(join(repository, path)), path).toBe(true);
  });

  it('gives headings unique anchors, in Korean too', () => {
    for (const [path, html] of files) {
      const ids = [...html.matchAll(/<h[1-6] id="([^"]+)"/g)].map((m) => m[1]);
      expect(new Set(ids).size, path).toBe(ids.length);
    }
    expect(files.get('ko/index.html')).toContain('<h2 id="구성요소">');
  });

  it('fails when a page is missing in a language', async () => {
    const copy = await mkdtemp(join(tmpdir(), 'docs-site-'));
    try {
      await cp(join(root, 'content'), join(copy, 'content'), { recursive: true });
      await cp(join(root, 'static'), join(copy, 'static'), { recursive: true });
      await rm(join(copy, 'content', 'ko', 'radar.md'));
      await expect(buildSite(copy)).rejects.toThrow('content/ko/radar.md is missing');
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });
});

describe('markdown', () => {
  it('rewrites page and repository links', () => {
    expect(rewriteHref('radar.md')).toBe('radar.html');
    expect(rewriteHref('radar.md#safety')).toBe('radar.html#safety');
    expect(rewriteHref('/docs/adr/0004-scope-guard.md')).toBe(
      `${REPOSITORY_BLOB}/docs/adr/0004-scope-guard.md`,
    );
    expect(rewriteHref('/server/')).toBe(`${REPOSITORY_TREE}/server/`);
    expect(rewriteHref('https://tranco-list.eu/')).toBe('https://tranco-list.eu/');
  });

  it('slugs headings in any script', () => {
    expect(slugify('Getting started')).toBe('getting-started');
    expect(slugify('동의와 법')).toBe('동의와-법');
    expect(slugify('`radar report`: rebuild!')).toBe('radar-report-rebuild');
  });

  it('takes the title from the first level-1 heading and requires one', () => {
    const { html, title } = renderMarkdown('# Hello *world*\n\n## A\n\n## A\n');
    expect(title).toBe('Hello *world*');
    expect(html).toContain('<h2 id="a">A</h2>');
    expect(html).toContain('<h2 id="a-1">A</h2>');
    expect(() => renderMarkdown('## no title')).toThrow();
  });

  it('escapes text placed in the template', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
  });
});
