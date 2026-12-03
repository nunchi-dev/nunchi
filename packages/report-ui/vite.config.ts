import { defineConfig, loadEnv, type Plugin } from 'vite';
import { readConfig } from './src/config.js';
import { contentSecurityPolicy } from './src/csp.js';

function csp(apiBase: string): Plugin {
  return {
    name: 'nunchi-report-csp',
    transformIndexHtml: {
      order: 'pre',
      handler(html, context) {
        // Build only: the dev server injects inline styles for hot reloading.
        if (context.server) return html;
        return html.replace(
          '<meta charset="utf-8" />',
          `<meta charset="utf-8" />\n    <meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(apiBase)}" />`,
        );
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'NUNCHI_REPORT_');
  return {
    envPrefix: 'NUNCHI_REPORT_',
    plugins: [csp(readConfig(env).apiBase)],
    build: { target: 'es2022', sourcemap: true },
  };
});
