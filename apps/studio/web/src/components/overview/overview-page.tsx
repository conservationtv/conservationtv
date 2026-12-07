import type { ComponentProps, FC } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

import { PageTitle } from '@/components/common/page';
import '@/components/auth/brand-glow.css';
import './overview-page.css';

const COLUMN = 'mx-auto w-full max-w-5xl px-4 @md/page:px-6 @2xl/page:px-10';

export const OverviewPage: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('@container/page isolate flex flex-col', className)} {...props} />;
};

export const OverviewPageHeader: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn(COLUMN, 'relative z-10 pt-8 pb-7 @2xl/page:pt-14 @2xl/page:pb-8', className)} {...props} />;
};

export const OverviewPageTitle: FC<ComponentProps<'h1'>> = ({ className, ...props }) => {
  return (
    <PageTitle
      className={cn('text-2xl leading-tight tracking-tight text-balance @2xl/page:text-[1.75rem]', className)}
      {...props}
    />
  );
};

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

export const OverviewPageBody: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn(COLUMN, 'flex flex-col gap-8 pt-8 pb-10 @2xl/page:pt-10', className)} {...props} />;
};
