import { defineConfig } from 'vitest/config';

// Unit tests of plain logic run in Node, without React Router's plugin: vite.config.ts is for serving and building.
export default defineConfig({
  test: { environment: 'node', include: ['test/**/*.test.ts'] }
});
