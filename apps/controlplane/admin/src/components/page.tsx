import type { ComponentProps, FC } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

// A page's parts, composed where they're used, as the studio's are (apps/studio/web/src/components/common/page.tsx):
// a centred column with a header (its title, a line about it, and its actions) over what it shows.
//
//   <Page>
//     <PageHeader>
//       <PageHeading>
//         <PageTitle>Relays</PageTitle>
//         <PageDescription>Each relay gatekeeper places sessions on.</PageDescription>
//       </PageHeading>
//       <PageActions>…</PageActions>
//     </PageHeader>
//     …
//   </Page>

/** The page's column: wide by default, for tables. Its margins follow the room the page has, not the window. */
export const Page: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return (
    <div className="@container/page">
      <div
        className={cn(
          'mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-6 @md/page:px-6 @2xl/page:px-10 @2xl/page:py-10',
          className
        )}
        {...props}
      />
    </div>
  );
};

/** The heading on the left, the actions on the right; beneath it where there isn't room for both. */
export const PageHeader: FC<ComponentProps<'header'>> = ({ className, ...props }) => {
  return <header className={cn('flex flex-wrap items-start justify-between gap-x-6 gap-y-4', className)} {...props} />;
};

export const PageHeading: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('flex min-w-0 flex-[1_1_16rem] flex-col gap-2', className)} {...props} />;
};

export const PageTitle: FC<ComponentProps<'h1'>> = ({ className, ...props }) => {
  return <h1 className={cn('text-custom-21 font-semibold text-foreground', className)} {...props} />;
};

export const PageDescription: FC<ComponentProps<'p'>> = ({ className, ...props }) => {
  return (
    <p
      className={cn('max-w-2xl text-custom-13 leading-(--leading-custom-body) text-custom-text-secondary', className)}
      {...props}
    />
  );
};

export const PageActions: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('flex shrink-0 flex-wrap items-center gap-2', className)} {...props} />;
};

/** A table's frame: bordered and rounded, scrolling sideways on its own where the page is narrower than it. */
export const TableFrame: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('overflow-hidden rounded-lg border border-border', className)} {...props} />;
};

/** What a table shows when there's nothing in it: one quiet line. */
export const EmptyRow: FC<ComponentProps<'p'>> = ({ className, ...props }) => {
  return <p className={cn('px-3 py-6 text-center text-custom-13 text-custom-text-secondary', className)} {...props} />;
};

/** Secondary text in a table cell: an ID, a time, a URL. */
export const Muted: FC<ComponentProps<'span'>> = ({ className, ...props }) => {
  return <span className={cn('text-custom-text-secondary', className)} {...props} />;
};

/** A monospaced value in a cell: an ID, a path. */
export const Code: FC<ComponentProps<'code'>> = ({ className, ...props }) => {
  return <code className={cn('font-mono text-[0.6875rem]', className)} {...props} />;
};
