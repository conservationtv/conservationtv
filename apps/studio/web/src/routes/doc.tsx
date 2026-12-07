import type { FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import type { ContentDocument } from '@conservationtv/content/parts';
import { Content } from '@conservationtv/content/runtime';
import { documents } from 'virtual:docs';

import type { Route } from './+types/doc';
import { BackLink } from '@/components/common/page';
import { Panel } from '@/components/common/panel';
import {
  CategoryBadge,
  CheckedStamp,
  DocBody,
  DocHeader,
  DocMain,
  DocPage,
  DocSide,
  DocSideNotes,
  DocSummary,
  DocTitle,
  SendLink
} from '@/components/docs/doc-page';
import { documentQueryOptions } from '@/queries/docs';

/**
 * The document's id is the rest of the path after /docs. Pre-rendering asks for each page with a trailing slash
 * (`/docs/first-camera/`), which isn't part of it.
 */
function documentId(splat: string): string {
  return splat.replace(/\/+$/, '');
}

/** The title and description come from the list compiled into the app, so they're there before the document loads. */
export const meta: Route.MetaFunction = ({ params }) => {
  const id = documentId(params['*']);
  const summary = documents.find(document => document.id === id);
  if (!summary) return [{ title: 'Not found · conservation.tv' }];
  return [{ title: `${summary.title} · conservation.tv` }, { name: 'description', content: summary.description }];
};

interface DocumentViewProps {
  document: ContentDocument;
}

/**
 * One document: its header, then its main column with the notes and the link beside it. Each optional piece (the
 * category, the summary, the checked date and the side notes) shows only when the document has it.
 */
const DocumentView: FC<DocumentViewProps> = ({ document }) => {
  return (
    <DocPage>
      <DocHeader>
        <BackLink to="/docs" className="mb-2">
          All docs
        </BackLink>
        {document.category && <CategoryBadge category={document.category} />}
        <DocTitle>{document.title}</DocTitle>
        {document.summary.length > 0 && (
          <DocSummary>
            <Content nodes={document.summary} />
          </DocSummary>
        )}
        {document.checked && <CheckedStamp date={document.checked} />}
      </DocHeader>
      <DocBody>
        <DocMain>
          <Content nodes={document.main} />
        </DocMain>
        <DocSide>
          {document.side.length > 0 && (
            <DocSideNotes>
              <Content nodes={document.side} />
            </DocSideNotes>
          )}
          <SendLink path={document.path} />
        </DocSide>
      </DocBody>
    </DocPage>
  );
};

/** A document from apps/studio/docs, at its path under /docs: `/docs/fix/camera-not-loading`. */
const DocRoute: FC<Route.ComponentProps> = ({ params }) => {
  const id = documentId(params['*']);
  const { data: document } = useSuspenseQuery(documentQueryOptions(id));
  if (!document) return <Panel title="No such page" description="There's no document at this address." />;
  return <DocumentView document={document} />;
};

export default DocRoute;
