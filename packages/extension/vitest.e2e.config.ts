import { defineConfig } from 'vitest/config';

// Browser tests: drive Chromium (and Firefox for the observer) through Playwright.
// Requires `pnpm exec playwright install chromium firefox` once per machine.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/e2e/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
