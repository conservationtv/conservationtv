import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['*.test.ts'],
    setupFiles: ['support/docker.ts'],
    testTimeout: 60_000,
    hookTimeout: 300_000
  }
});
