import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: resolve(import.meta.dirname, 'src/renderer'),
  base: './',
  plugins: [tailwindcss(), react()],
  server: { port: 6430, strictPort: true },
  build: { outDir: resolve(import.meta.dirname, 'dist/renderer'), emptyOutDir: true }
});
