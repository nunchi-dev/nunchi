import { defineConfig, devices } from '@playwright/test';

// Browser tests load the generated catalog (generated/nunchi-css.v1.json) into host pages served by
// test/browser/probe-server.ts and decode the probe loads the server records. Run them with
// `pnpm test:browser`; CI picks the projects per runner (Chromium and Firefox on Ubuntu, WebKit
// and Google Chrome on macOS).
const CI = Boolean(process.env.CI);

export default defineConfig({
  testDir: './test/browser',
  testMatch: '**/*.spec.ts',
  // Traces stay inside node_modules, which git and Biome already ignore.
  outputDir: 'node_modules/.cache/playwright',
  fullyParallel: true,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  reporter: CI ? [['github'], ['list']] : 'list',
  timeout: 60_000,
  use: { trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    // The installed Google Chrome (local runs, and Chrome on the macOS runner).
    { name: 'chrome', use: { ...devices['Desktop Chrome'], channel: 'chrome' } },
  ],
});
