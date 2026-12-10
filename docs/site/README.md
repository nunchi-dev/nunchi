# Documentation site

The Nunchi documentation site in English and Korean (`@nunchi/docs-site`). Pages are Markdown in
`content/en/` and `content/ko/`; a small generator (`src/`, using
[marked](https://marked.js.org/)) renders them into one HTML template with navigation, a language
switch and heading anchors, and writes static files to `dist/`.

```sh
pnpm --filter @nunchi/docs-site build   # → docs/site/dist
pnpm --filter @nunchi/docs-site test    # page coverage per language, links, anchors
```

Open `dist/index.html`; it forwards to the visitor's language (Korean browsers get `ko/`).

## Writing pages

- Every page in `PAGES` (`src/site.ts`) must exist in every language, and every Markdown file must
  be listed there; the build fails otherwise.
- Start each page with a level-1 heading; it becomes the page title.
- Link sibling pages by file name (`radar.md`); link repository files by their path from the
  repository root (`/docs/adr/0004-scope-guard.md`, `/server/`), which the build turns into GitHub
  links. The tests check that those files exist.
- English is the reference; keep the Korean page in step in the same pull request.

Publishing (for example to GitHub Pages) is not set up yet.

Owned by track W8 (launch assets).
