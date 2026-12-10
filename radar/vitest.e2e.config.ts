import { defineConfig } from 'vitest/config';

// Crawls the local synthetic web with Chromium. Needs `pnpm exec playwright install chromium`.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/e2e/**/*.test.ts'],
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
