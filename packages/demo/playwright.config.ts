import { defineConfig, devices } from '@playwright/test';
import { DEMO } from './test/browser/addresses.mjs';

// Live browser tests: the built demo against the real capture server, on this machine only
// (test/browser/stack.mjs). Run them with `pnpm test:browser`; they need Go and uv.
const CI = Boolean(process.env.CI);

export default defineConfig({
  testDir: './test/browser',
  testMatch: '**/*.spec.ts',
  // Traces stay inside node_modules, which git and Biome already ignore.
  outputDir: 'node_modules/.cache/playwright',
  fullyParallel: true,
  // A run of the SDK reads canvases, audio and fonts: more at once make each other slow.
  workers: CI ? 2 : 3,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  reporter: CI ? [['github'], ['list']] : 'list',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: DEMO,
    locale: 'en-US',
    // The certificate is made for the run, and nothing trusts it.
    ignoreHTTPSErrors: true,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: {
    command: 'node test/browser/stack.mjs',
    url: DEMO,
    ignoreHTTPSErrors: true,
    reuseExistingServer: !CI,
    // It builds the capture server and the demo first.
    timeout: 300_000,
    stdout: 'ignore',
    stderr: 'pipe',
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
  },
});
