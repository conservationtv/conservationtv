import type { ComponentProps, FC } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

import { PageTitle } from '@/components/common/page';
import '@/components/auth/brand-glow.css';
import './overview-page.css';

// The overview's page: a Page's column, with its header above a horizon (a line the width of the page, with the
// brand's light rising off it behind the title, as it does off the sign-in card) and its body below. Composed by the
// route:
//
//   <OverviewPage>
//     <OverviewPageHeader>
//       <PageHeader>…<OverviewPageTitle>…</OverviewPageTitle>…</PageHeader>
//     </OverviewPageHeader>
//     <OverviewHorizon />
//     <OverviewPageBody>…</OverviewPageBody>
//   </OverviewPage>

/** The page's column: a Page's own margins, and the edges the header, the horizon's light and the body keep to. */
const COLUMN = 'mx-auto w-full max-w-5xl px-4 @md/page:px-6 @2xl/page:px-10';

/** The page, measured as a Page is (`@container/page`). */
export const OverviewPage: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('@container/page isolate flex flex-col', className)} {...props} />;
};

/** The header's room above the horizon, over the light rising behind it. */
export const OverviewPageHeader: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn(COLUMN, 'relative z-10 pt-8 pb-7 @2xl/page:pt-14 @2xl/page:pb-8', className)} {...props} />;
};

/** The organisation's name, set as the wordmark is on the way in: larger and tighter than a page's title. */
export const OverviewPageTitle: FC<ComponentProps<'h1'>> = ({ className, ...props }) => {
  return (
    <PageTitle
      className={cn('text-2xl leading-tight tracking-tight text-balance @2xl/page:text-[1.75rem]', className)}
      {...props}
    />
  );
};

/**
 * The line between the header and the body, the width of the page and fading before its edges, with the brand's light
 * on it over the column: rising behind the header, and lighting the line where it meets it.
 */
export const OverviewHorizon: FC = () => {
  return (
    <div aria-hidden className="pointer-events-none relative h-px shrink-0">
      <div className="overview-horizon absolute inset-0" />
      <div className={cn(COLUMN, 'absolute inset-x-0 bottom-full h-28 @2xl/page:h-36')}>
        <div className="overview-glow brand-glow brand-glow-up size-full" />
      </div>
      <div className={cn(COLUMN, 'absolute inset-0')}>
        <div className="brand-glow-edge size-full" />
      </div>
    </div>
  );
};

/** What's below the horizon, in the column. */
export const OverviewPageBody: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn(COLUMN, 'flex flex-col gap-8 pt-8 pb-10 @2xl/page:pt-10', className)} {...props} />;
};
