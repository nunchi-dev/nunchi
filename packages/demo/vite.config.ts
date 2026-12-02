import { defineConfig, loadEnv, type Plugin } from 'vite';
import { readConfig } from './src/config.js';
import { contentSecurityPolicy } from './src/csp.js';
import { i18n, LOCALES } from './src/i18n/index.js';
import { allShareCards, ogImagePath } from './src/share/card.js';
import { renderOgPng } from './src/share/og-png.js';
import { renderSharePage, SHARE_CSS } from './src/share/page.js';

function demoPages(env: Record<string, string>): Plugin {
  const config = readConfig(env);
  const ogDefault = `${config.publicOrigin}/og/default.png`;
  return {
    name: 'nunchi-demo-pages',
    transformIndexHtml: {
      order: 'pre',
      handler(html, context) {
        const withOg = html.replace('%NUNCHI_OG_IMAGE%', ogDefault);
        if (context.server) return withOg;
        // Build only: the dev server injects inline styles for hot reloading.
        return withOg.replace(
          '<meta charset="utf-8" />',
          `<meta charset="utf-8" />\n    <meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(config.apiBase)}" />`,
        );
      },
    },
    generateBundle() {
      // Pre-rendered share pages and language-neutral Open Graph images: crawlers do not run
      // JavaScript, so every shareable card exists as a static file.
      this.emitFile({ type: 'asset', fileName: 'og/default.png', source: renderOgPng(null) });
      this.emitFile({ type: 'asset', fileName: 's/share.css', source: SHARE_CSS });
      for (const card of allShareCards()) {
        this.emitFile({
          type: 'asset',
          fileName: ogImagePath(card).slice(1),
          source: renderOgPng(card),
        });
        for (const locale of LOCALES) {
          const page = renderSharePage(i18n(locale), card, config.publicOrigin);
          this.emitFile({ type: 'asset', fileName: page.fileName, source: page.html });
        }
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'NUNCHI_DEMO_');
  return {
    envPrefix: 'NUNCHI_DEMO_',
    plugins: [demoPages(env)],
    build: {
      target: 'es2022',
      sourcemap: true,
    },
  };
});
