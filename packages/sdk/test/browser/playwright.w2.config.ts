import { defineConfig, devices } from '@playwright/test';

/**
 * Temporary Playwright configuration of track W2 (render, audio, media and network collectors) in
 * three engines. It moves into the shared W1 harness once that lands on main. From packages/sdk:
 *
 *   pnpm exec playwright install chromium firefox webkit
 *   pnpm exec playwright test -c test/browser/playwright.w2.config.ts
 *
 * The web server builds the SDK (dist/) and serves it with the fixtures in test/fixtures/w2. It
 * runs from this directory (Playwright's default working directory for `webServer`).
 */
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
const port = Number(env?.W2_PORT ?? 47320);

export default defineConfig({
  testDir: '.',
  testMatch: ['{render,audio,media,network}/**/*.spec.ts'],
  // Inside node_modules so that the root .gitignore already covers it.
  outputDir: '../../node_modules/.playwright-w2/test-results',
  fullyParallel: true,
  // Collector timeouts are wall-clock; too many browsers at once on one machine skews them.
  workers: 4,
  forbidOnly: Boolean(env?.CI),
  retries: 0,
  reporter: [['list']],
  timeout: 60_000,
  use: { baseURL: `http://localhost:${port}` },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: {
    command: 'pnpm run build && node ../fixtures/w2/server.mjs',
    url: `http://localhost:${port}/test/fixtures/w2/page.html`,
    reuseExistingServer: !env?.CI,
    timeout: 120_000,
    env: { W2_PORT: String(port) },
  },
});
