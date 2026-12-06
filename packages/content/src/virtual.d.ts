// The plugin's virtual modules (src/vite.ts). An app reads them in with
// `/// <reference types="@conservationtv/content/virtual" />`.

declare module 'virtual:docs' {
  import type { ContentDocument, DocumentSummary } from '@conservationtv/content/parts';

  /** Every document's summary, in order. */
  export const documents: readonly DocumentSummary[];
  /** One document's parts, loaded on demand; null when there is no document with that id. */
  export function loadDocument(id: string): Promise<ContentDocument | null>;
}
