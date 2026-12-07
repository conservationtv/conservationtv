import { resolve } from 'node:path';
import type { ContentOptions } from '@conservationtv/content/vite';

export const docsContent: ContentOptions = {
  root: resolve(import.meta.dirname, '../docs'),
  base: '/docs'
};
