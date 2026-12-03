import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Pure modules run in Node; DOM tests opt in with a `@vitest-environment jsdom` docblock.
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
