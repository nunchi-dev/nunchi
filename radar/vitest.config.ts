import { defineConfig } from 'vitest/config';

// Unit tests: no browser. The crawl of the local synthetic web is in test/e2e.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/unit/**/*.test.ts'],
  },
});
