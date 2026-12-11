import { defineConfig, loadEnv, type Plugin } from 'vite';
import { readConfig } from './src/config.js';
import { contentSecurityPolicy } from './src/csp.js';
import { i18n, LOCALES } from './src/i18n/index.js';
import { allShareCards, ogImagePath } from './src/share/card.js';
import { renderOgPng } from './src/share/og-png.js';
import { renderSharePage, SHARE_CSS } from './src/share/page.js';

/**
 * The SDK starts its workers and its sandboxed frame from files next to its own modules:
 * `new URL('./worker.js', import.meta.url)`. Vite would inline such a file as it is, as a `data:`
 * URL, which the content security policy blocks and whose imports lead nowhere. This bundles each
 * of them into a script of the page's origin instead.
 */
function sdkScripts(): Plugin {
  return {
    name: 'nunchi-sdk-scripts',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replaceAll('\\', '/').includes('/sdk/dist/')) return null;
      const imports: string[] = [];
      const bundled = code.replace(
        /new URL\('(\.[^']+\.js)', import\.meta\.url\)/g,
        (_expression, path: string) => {
          const name = `sdkScript${imports.length}`;
          imports.push(`import ${name} from '${path}?worker&url';`);
          return `new URL(${name}, import.meta.url)`;
        },
      );
      if (imports.length === 0) return null;
      // On the first line, so that the source map still fits.
      return { code: imports.join(' ') + bundled, map: null };
    },
  };
}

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
          `<meta charset="utf-8" />\n    <meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(config)}" />`,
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
    plugins: [sdkScripts(), demoPages(env)],
    // The micro-benchmark starts workers of its own, inside the SDK's worker too.
    worker: { plugins: () => [sdkScripts()] },
    build: {
      target: 'es2022',
      sourcemap: true,
    },
  };
});
