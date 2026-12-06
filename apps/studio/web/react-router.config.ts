import type { Config } from '@react-router/dev/config';
import { documentPaths } from '@conservationtv/content/vite';
import { docsContent } from './docs.config.ts';

// Framework mode as a single-page app: the studio API is a separate Worker, so there is no server here. The build
// pre-renders the pages that read nothing from the API as they render: the homepage into build/client/index.html, and
// the documents under apps/studio/docs (docs.config.ts), their list and each of them, into build/client/docs/. The
// root's HydrateFallback goes into build/client/__spa-fallback.html, which the Worker serves for every other page.
export default {
  appDirectory: 'src',
  ssr: false,
  prerender: async () => ['/', docsContent.base, ...(await documentPaths(docsContent))]
} satisfies Config;
