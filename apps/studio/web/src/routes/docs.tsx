import type { FC } from 'react';
import { Link } from 'react-router';
import type { DocumentSummary } from '@conservationtv/content/parts';
import { documents } from 'virtual:docs';

import type { Route } from './+types/docs';
import { CategoryBadge, DocHeader, DocPage, DocTitle } from '@/components/docs/doc-page';

export const meta: Route.MetaFunction = () => [
  { title: 'Docs · conservation.tv' },
  { name: 'description', content: 'Guides, fixes and tips for running cameras and shows on conservation.tv.' }
];

interface DocumentCardProps {
  document: DocumentSummary;
}

/** One document in the list: its kind, its title and what it covers, as one link. */
const DocumentCard: FC<DocumentCardProps> = ({ document }) => {
  return (
    <li>
      <Link
        to={document.path}
        className="flex h-full flex-col items-start gap-2 rounded-xl bg-card p-4 shadow-xs ring-1 ring-foreground/8 transition-shadow hover:shadow-sm hover:ring-foreground/20 focus-visible:outline-2 focus-visible:outline-ring"
      >
        {document.category && <CategoryBadge category={document.category} />}
        <span className="text-custom-15 font-semibold">{document.title}</span>
        <span className="text-custom-13 text-pretty text-muted-foreground">{document.description}</span>
      </Link>
    </li>
  );
};

/** Every document, in their order. The list is compiled into the app, so it needs nothing loaded. */
const DocsRoute: FC = () => {
  return (
    <DocPage>
      <DocHeader>
        <DocTitle>Docs</DocTitle>
        <p className="text-custom-15 text-custom-text-body">Guides, fixes and tips for running cameras and shows.</p>
      </DocHeader>
      <ul className="grid gap-3 sm:grid-cols-2">
        {documents.map(document => (
          <DocumentCard key={document.id} document={document} />
        ))}
      </ul>
    </DocPage>
  );
};

export default DocsRoute;
