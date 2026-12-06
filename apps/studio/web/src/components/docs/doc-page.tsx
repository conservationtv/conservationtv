import { useState, type ComponentProps, type FC } from 'react';
import {
  CheckIcon,
  LightbulbIcon,
  LinkIcon,
  MapTrifoldIcon,
  SealCheckIcon,
  ShareIcon,
  WrenchIcon,
  type Icon
} from '@phosphor-icons/react';
import type { Category } from '@conservationtv/content/parts';
import { Badge } from '@conservationtv/ui/components/badge';
import { Button } from '@conservationtv/ui/components/button';
import { cn } from '@conservationtv/ui/lib/utils';

// A document's page, composed where it is shown (routes/doc.tsx). The document's own pieces go in with <Content>:
//
//   <DocPage>
//     <DocHeader>
//       <BackLink to="/docs">All docs</BackLink>
//       <CategoryBadge category="guide" />
//       <DocTitle>…</DocTitle>
//       <DocSummary><Content nodes={document.summary} /></DocSummary>
//       <CheckedStamp date="2026-11-21" />
//     </DocHeader>
//     <DocBody>
//       <DocMain><Content nodes={document.main} /></DocMain>
//       <DocSide>
//         <DocSideNotes><Content nodes={document.side} /></DocSideNotes>
//         <SendLink path={document.path} />
//       </DocSide>
//     </DocBody>
//   </DocPage>

/** The page's column, a little narrower than the app's pages: documents are read, not scanned. */
export const DocPage: FC<ComponentProps<'article'>> = ({ className, ...props }) => {
  return (
    <article
      className={cn('mx-auto flex w-full max-w-5xl flex-col gap-10 px-4 pt-6 pb-20 sm:px-6 sm:pt-10', className)}
      {...props}
    />
  );
};

export const DocHeader: FC<ComponentProps<'header'>> = ({ className, ...props }) => {
  return <header className={cn('flex max-w-2xl flex-col items-start gap-3', className)} {...props} />;
};

export const DocTitle: FC<ComponentProps<'h1'>> = ({ className, ...props }) => {
  return (
    <h1
      className={cn('text-2xl leading-tight font-semibold tracking-tight text-balance sm:text-[1.75rem]', className)}
      {...props}
    />
  );
};

/** The whole answer in a paragraph or two, under the title. */
export const DocSummary: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return (
    <div
      className={cn('flex flex-col gap-3 text-custom-15 leading-6 text-pretty text-custom-text-body', className)}
      {...props}
    />
  );
};

interface CategoryLook {
  label: string;
  icon: Icon;
}

const categories = {
  guide: { label: 'Guide', icon: MapTrifoldIcon },
  fix: { label: 'Fix', icon: WrenchIcon },
  tip: { label: 'Tip', icon: LightbulbIcon }
} satisfies Record<Category, CategoryLook>;

export interface CategoryBadgeProps {
  category: Category;
}

/** What kind of document it is, as a word and an icon. */
export const CategoryBadge: FC<CategoryBadgeProps> = ({ category }) => {
  const { label, icon: CategoryIcon } = categories[category];
  return (
    <Badge variant="secondary" className="h-5 gap-1 px-2 text-custom-11 font-medium ring-1 ring-foreground/8">
      <CategoryIcon aria-hidden="true" className="size-3" />
      {label}
    </Badge>
  );
};

export interface CheckedStampProps {
  /** `YYYY-MM-DD`. */
  date: string;
}

const checkedFormat = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC'
});

/** When every claim on the page was last checked against its sources. */
export const CheckedStamp: FC<CheckedStampProps> = ({ date }) => {
  const day = new Date(`${date}T00:00:00Z`);
  return (
    <p className="flex items-center gap-1.5 text-custom-12 text-muted-foreground">
      <SealCheckIcon aria-hidden="true" className="size-3.5" />
      <span>
        Checked <time dateTime={date}>{checkedFormat.format(day)}</time>
      </span>
    </p>
  );
};

/** The body beside its side column, which drops below it on a narrow screen. */
export const DocBody: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('grid gap-10 lg:grid-cols-[minmax(0,1fr)_15rem] lg:gap-12', className)} {...props} />;
};

/** The document's body, measured so its choice cards sit side by side once they fit (`@container/doc`). */
export const DocMain: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return (
    <div
      className={cn('@container/doc flex min-w-0 flex-col gap-10 text-custom-13 leading-[1.6]', className)}
      {...props}
    />
  );
};

export const DocSide: FC<ComponentProps<'aside'>> = ({ className, ...props }) => {
  return <aside className={cn('flex flex-col gap-5 lg:sticky lg:top-8 lg:self-start', className)} {...props} />;
};

/** The document's own notes beside it (`:::else`, `:::next`), together in a card. Leave it out when there are none. */
export const DocSideNotes: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return (
    <div
      className={cn('flex flex-col gap-4 rounded-xl bg-card/60 p-4 ring-1 ring-foreground/8', className)}
      {...props}
    />
  );
};

/** How long the tick shows after copying. */
const COPIED_MS = 1_500;

export interface SendLinkProps {
  /** The document's path in the app: `/docs/first-camera`. */
  path: string;
}

/**
 * The page's address, to send to someone who needs it, and a button to copy it. The address is read when copying, not
 * while rendering, as the page is rendered at build time where there is no window.
 */
export const SendLink: FC<SendLinkProps> = ({ path }) => {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(new URL(path, window.location.origin).href);
    setCopied(true);
    setTimeout(() => setCopied(false), COPIED_MS);
  };
  return (
    <div className="flex flex-col items-start gap-2 px-4 text-custom-13 first:px-0">
      <p className="flex items-center gap-1.5 text-custom-11 font-semibold tracking-custom-label text-muted-foreground uppercase">
        <ShareIcon aria-hidden="true" className="size-3" />
        Send this page
      </p>
      <Button variant="outline" size="sm" onClick={copy}>
        {copied ? <CheckIcon aria-hidden="true" /> : <LinkIcon aria-hidden="true" />}
        {copied ? 'Copied' : 'Copy link'}
      </Button>
    </div>
  );
};
