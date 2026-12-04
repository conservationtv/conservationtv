import { resolve } from 'node:path';
import { reactRouter } from '@react-router/dev/vite';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** React Compiler's step alone, as in the studio web app: React Router's plugin owns the rest of the React setup. */
const reactCompiler = react({ compiler: true }).filter(
  plugin => plugin && 'name' in plugin && plugin.name === 'vite:react-compiler'
);

/** The gatekeeper's dev server (its vite.config.ts), which answers the admin API and the SDK's handshake. */
const GATEKEEPER_URL = 'http://localhost:6422';

export default defineConfig({
  // Served by the gatekeeper Worker beneath /admin/, so every asset URL is too.
  base: '/admin/',
  plugins: [tailwindcss(), reactCompiler, reactRouter()],
  // Beside the studio's web app (6420), its API (6421), the gatekeeper (6422) and the review tool (6423). The admin
  // API is same-origin when deployed; here it is proxied to the gatekeeper, whose ADMIN_DEV_IDENTITY stands in for
  // Cloudflare Access.
  server: {
    port: 6424,
    proxy: {
      '/admin/api': GATEKEEPER_URL,
      '/operations.json': GATEKEEPER_URL,
      '/openapi.json': GATEKEEPER_URL
    }
  },
  optimizeDeps: {
    entries: ['src/**/*.tsx', '../../../packages/ui/src/**/*.tsx']
  },
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, './src')
    }
  }
});
