import { cloudflare } from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [tailwindcss(), react({ compiler: true }), cloudflare()],
  server: { port: 6423 },
  // Syntax highlighting runs in Web Workers, which Vite bundles as ES modules.
  worker: { format: 'es' }
});
