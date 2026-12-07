declare module 'virtual:docs' {
  import type { ContentDocument, DocumentSummary } from '@conservationtv/content/parts';

  export const documents: readonly DocumentSummary[];
  /** One document's parts, loaded on demand; null when there is no document with that id. */
  export function loadDocument(id: string): Promise<ContentDocument | null>;
}
