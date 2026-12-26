import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@conservationtv/ui/globals.css';
import '@conservationtv/ui/canvas.css';
import { App } from './app.tsx';

// In a browser rather than the app, during development: the development server answers the app's commands (browser.ts).
if (import.meta.env.DEV && !('__TAURI_INTERNALS__' in window)) {
  const { install } = await import('./browser.ts');
  install();
}

// The UI kit's dark theme is the `dark` class on the root: follow the system's appearance.
const dark = window.matchMedia('(prefers-color-scheme: dark)');
const followAppearance = () => document.documentElement.classList.toggle('dark', dark.matches);
followAppearance();
dark.addEventListener('change', followAppearance);

const root = document.getElementById('root');
if (root === null) throw new Error('The page has no #root');
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>
);
