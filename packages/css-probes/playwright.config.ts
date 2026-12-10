import { defineConfig, devices } from '@playwright/test';

// Browser tests load the generated catalog (generated/nunchi-css.v1.json) into host pages served by
// test/browser/probe-server.ts and decode the probe loads the server records. Run them with
// `pnpm test:browser`; CI picks the projects per runner (Chromium and Firefox on Ubuntu; WebKit,
// Google Chrome and Firefox on macOS; Chromium, Google Chrome, Microsoft Edge and Firefox on
// Windows).
const CI = Boolean(process.env.CI);

// Playwright starts headless Chromium with --hide-scrollbars, which leaves measure.scrollbar
// nothing to measure; the host-page tests compare scrollbar readings (review round 3,
// css-probes-3).
const scrollbars = { launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } };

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
    { name: 'chromium', use: { ...devices['Desktop Chrome'], ...scrollbars } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    // The installed Google Chrome and Microsoft Edge (local runs, and the macOS and Windows runners).
    { name: 'chrome', use: { ...devices['Desktop Chrome'], ...scrollbars, channel: 'chrome' } },
    { name: 'msedge', use: { ...devices['Desktop Edge'], ...scrollbars, channel: 'msedge' } },
  ],
});
