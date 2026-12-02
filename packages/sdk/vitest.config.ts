import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Browser specs (test/browser/**/*.spec.ts) run with Playwright: `pnpm test:browser`.
    exclude: ['test/browser/**', 'node_modules/**'],
  },
});
