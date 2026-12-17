import { defineConfig, loadEnv, type Plugin } from 'vite';
import { readConfig } from './src/config.js';
import { contentSecurityPolicy } from './src/csp.js';
import { adminProxy } from './src/dev-proxy.js';

function csp(apiBase: string, snapshotUrl: string): Plugin {
  return {
    name: 'nunchi-report-csp',
    transformIndexHtml: {
      order: 'pre',
      handler(html, context) {
        // Build only: the dev server injects inline styles for hot reloading.
        if (context.server) return html;
        return html.replace(
          '<meta charset="utf-8" />',
          `<meta charset="utf-8" />\n    <meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(apiBase, snapshotUrl)}" />`,
        );
      },
    },
  };
}

export default defineConfig(({ mode, command }) => {
  const config = readConfig(loadEnv(mode, process.cwd(), 'NUNCHI_REPORT_'));
  // NUNCHI_ADMIN_* stay in this process: envPrefix keeps them out of the page.
  const proxy =
    command === 'serve'
      ? adminProxy(loadEnv(mode, process.cwd(), 'NUNCHI_ADMIN_'), config.apiBase)
      : null;
  return {
    envPrefix: 'NUNCHI_REPORT_',
    plugins: [csp(config.apiBase, config.snapshotUrl)],
    build: { target: 'es2022', sourcemap: true },
    ...(proxy ? { server: { proxy }, preview: { proxy } } : {}),
  };
});
