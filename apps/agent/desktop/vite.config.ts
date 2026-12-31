import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The window: one page, served by Vite to `tauri dev` and built into dist/ for the bundle (src-tauri/tauri.conf.json's
// `build`). React Compiler as in the studio web app, through the native compiler in `@vitejs/plugin-react`.
export default defineConfig({
  plugins: [tailwindcss(), react({ compiler: true })],
  // Assets addressed relative to the page, which Tauri serves from its own origin.
  base: './',
  // Beside the studio's dev servers (6420 up, apps/studio/web/vite.config.ts), on a port of its own: devUrl.
  server: {
    port: 6430,
    strictPort: true,
    // In a browser, `pnpm dev`: what the app would answer over IPC, from the development server (apps/agent/dev), which
    // answers only to its own name. In `tauri dev` nothing asks for it.
    proxy: { '/api': { target: 'http://127.0.0.1:6429', changeOrigin: true } },
    // Cargo's side reloads itself; Vite only watches the window.
    watch: { ignored: ['**/src-tauri/**'] }
  },
  clearScreen: false,
  // One bundle, read from the app's own files rather than the network, so its size doesn't hold up the window.
  build: { outDir: resolve(import.meta.dirname, 'dist'), emptyOutDir: true, chunkSizeWarningLimit: 1024 }
});
