import { defineConfig } from 'vitest/config';

// Unit tests: pure logic, no browser. Browser tests live in test/e2e (vitest.e2e.config.ts).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/unit/**/*.test.ts'],
  },
});
