import { queryOptions } from '@tanstack/react-query';
import { loadDocument } from 'virtual:docs';

// The documents under apps/studio/docs, compiled at build time by @conservationtv/content (vite.config.ts). Each is
// its own module, loaded the first time its page is shown; nothing here calls the API, so the pages pre-render.

/** One document's parts, or null when no document has that id. They only change with a release. */
export const documentQueryOptions = (id: string) =>
  queryOptions({
    queryKey: ['docs', id] as const,
    queryFn: () => loadDocument(id),
    staleTime: 'static'
  });
