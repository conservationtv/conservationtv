import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Unit tests of plain logic run in Node, without React Router's plugin: vite.config.ts is for serving and building.
export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: { environment: 'node', include: ['test/**/*.test.ts'] }
});
