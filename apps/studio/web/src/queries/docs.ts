import { queryOptions } from '@tanstack/react-query';
import { loadDocument } from 'virtual:docs';

/** One document's parts, or null when no document has that id. They only change with a release. */
export const documentQueryOptions = (id: string) =>
  queryOptions({
    queryKey: ['docs', id] as const,
    queryFn: () => loadDocument(id),
    staleTime: 'static'
  });
