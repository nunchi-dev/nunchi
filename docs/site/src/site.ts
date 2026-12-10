/**
 * The documentation site: Markdown pages in content/<language>/ rendered into one HTML template.
 * Every page exists in every language; the build fails otherwise.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renderMarkdown } from './markdown.ts';

export const LANGUAGES = ['en', 'ko'] as const;
export type Language = (typeof LANGUAGES)[number];

export interface PageDefinition {
  slug: string;
  nav: Record<Language, string>;
}

/** Pages in navigation order. */
export const PAGES: readonly PageDefinition[] = [
  { slug: 'index', nav: { en: 'Overview', ko: '개요' } },
  { slug: 'getting-started', nav: { en: 'Getting started', ko: '시작하기' } },
  { slug: 'architecture', nav: { en: 'Architecture', ko: '구조' } },
  { slug: 'extension', nav: { en: 'Extension', ko: '확장 프로그램' } },
  { slug: 'radar', nav: { en: 'Radar', ko: 'Radar' } },
  { slug: 'responsible-use', nav: { en: 'Responsible use', ko: '책임 있는 사용' } },
];

const LANGUAGE_NAMES: Record<Language, string> = { en: 'English', ko: '한국어' };

const UI: Record<Language, { navLabel: string; footer: string; source: string }> = {
  en: {
    navLabel: 'Documentation',
    footer: 'Nunchi is pre-alpha. Apache License 2.0.',
    source: 'Source on GitHub',
  },
  ko: {
    navLabel: '문서',
    footer: 'Nunchi는 프리알파 단계입니다. Apache License 2.0.',
    source: 'GitHub 소스',
  },
};

export const REPOSITORY = 'https://github.com/nunchi-dev/nunchi';

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderPage(options: {
  language: Language;
  page: PageDefinition;
  title: string;
  body: string;
}): string {
  const { language, page, title, body } = options;
  const ui = UI[language];
  const nav = PAGES.map((p) => {
    const current = p.slug === page.slug ? ' aria-current="page"' : '';
    return `<a href="${p.slug}.html"${current}>${escapeHtml(p.nav[language])}</a>`;
  }).join('\n        ');
  const alternates = LANGUAGES.filter((l) => l !== language)
    .map(
      (l) =>
        `<a class="language" href="../${l}/${page.slug}.html" hreflang="${l}" lang="${l}">${LANGUAGE_NAMES[l]}</a>`,
    )
    .join('');
  const links = LANGUAGES.map(
    (l) => `<link rel="alternate" hreflang="${l}" href="../${l}/${page.slug}.html">`,
  ).join('\n    ');
  return `<!doctype html>
<html lang="${language}">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)} · Nunchi</title>
    <link rel="stylesheet" href="../style.css">
    ${links}
  </head>
  <body>
    <header class="site-header">
      <a class="brand" href="index.html">Nunchi <span lang="ko">눈치</span></a>
      <nav aria-label="${escapeHtml(ui.navLabel)}">${nav}</nav>
      ${alternates}
    </header>
    <main class="content">
${body}
    </main>
    <footer class="site-footer">
      <p>${escapeHtml(ui.footer)} <a href="${REPOSITORY}">${escapeHtml(ui.source)}</a></p>
    </footer>
  </body>
</html>
`;
}

/** Entry page: sends the visitor to their language, with plain links as the fallback. */
export function renderRoot(): string {
  const links = LANGUAGES.map(
    (l) =>
      `<li><a href="${l}/index.html" hreflang="${l}" lang="${l}">${LANGUAGE_NAMES[l]}</a></li>`,
  ).join('');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Nunchi documentation</title>
    <link rel="stylesheet" href="style.css">
    <script>
      location.replace((navigator.language || '').toLowerCase().startsWith('ko') ? 'ko/index.html' : 'en/index.html');
    </script>
  </head>
  <body>
    <main class="content">
      <h1>Nunchi</h1>
      <ul>${links}</ul>
    </main>
  </body>
</html>
`;
}

/** Builds every page in memory: output path → content. */
export async function buildSite(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const language of LANGUAGES) {
    const dir = join(root, 'content', language);
    const available = new Set((await readdir(dir)).filter((f) => f.endsWith('.md')));
    for (const page of PAGES) {
      const file = `${page.slug}.md`;
      if (!available.has(file)) throw new Error(`content/${language}/${file} is missing`);
      available.delete(file);
      const markdown = await readFile(join(dir, file), 'utf8');
      const { html, title } = renderMarkdown(markdown);
      files.set(`${language}/${page.slug}.html`, renderPage({ language, page, title, body: html }));
    }
    if (available.size > 0) {
      throw new Error(
        `content/${language} has pages missing from PAGES: ${[...available].join(', ')}`,
      );
    }
  }
  files.set('index.html', renderRoot());
  files.set('style.css', await readFile(join(root, 'static', 'style.css'), 'utf8'));
  return files;
}
