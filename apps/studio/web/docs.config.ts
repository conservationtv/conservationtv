import { resolve } from 'node:path';
import type { ContentOptions } from '@conservationtv/content/vite';

/**
 * The app's documents: the Markdown under apps/studio/docs, served under /docs. Vite compiles them (vite.config.ts)
 * and React Router pre-renders a page for each (react-router.config.ts).
 */
export const docsContent: ContentOptions = {
  root: resolve(import.meta.dirname, '../docs'),
  base: '/docs'
};
