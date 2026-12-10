import { defineConfig, devices } from '@playwright/test';

// Browser tests run the built SDK (dist/) in Chromium, Firefox and WebKit against the mock
// ingest server in test/browser/server.mjs. Run them with `pnpm test:browser`.
const PORT = Number(process.env.NUNCHI_TEST_PORT ?? 4317);
const CI = Boolean(process.env.CI);

/** Measures how long a full run takes, so it runs with nothing beside it. */
const TIMING = '**/core/timing.spec.ts';

export default defineConfig({
  testDir: './test/browser',
  testMatch: '**/*.spec.ts',
  // Traces and screenshots stay inside node_modules, which git and Biome already ignore.
  outputDir: 'node_modules/.cache/playwright',
  fullyParallel: true,
  // Several engines on one machine: more workers make timing-sensitive specs flaky.
  workers: CI ? 2 : 4,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  reporter: CI ? [['github'], ['list']] : 'list',
  timeout: 60_000,
  use: {
    // http://localhost is a secure context, so secure-context APIs are available.
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
  },
  // The timing projects run last and one after another: each waits for the one it depends on, and
  // the first for every other test. To run only them, pass `--no-deps --workers=1`.
  projects: [
    { name: 'chromium', testIgnore: TIMING, use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', testIgnore: TIMING, use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', testIgnore: TIMING, use: { ...devices['Desktop Safari'] } },
    {
      name: 'timing-chromium',
      testMatch: TIMING,
      dependencies: ['chromium', 'firefox', 'webkit'],
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'timing-firefox',
      testMatch: TIMING,
      dependencies: ['timing-chromium'],
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'timing-webkit',
      testMatch: TIMING,
      dependencies: ['timing-firefox'],
      use: { ...devices['Desktop Safari'] },
    },
  ],
  webServer: {
    command: `node test/browser/server.mjs --port ${PORT}`,
    url: `http://localhost:${PORT}/__test/health`,
    reuseExistingServer: !CI,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
