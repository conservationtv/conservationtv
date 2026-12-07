import type { ComponentProps, FC } from 'react';
import { TabsList, TabsTrigger } from '@conservationtv/ui/components/tabs';
import { cn } from '@conservationtv/ui/lib/utils';

export const PageTabsBar: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return (
    <div
      data-slot="page-tabs-bar"
      className={cn('@container/page-tabs flex items-center gap-4 border-b border-border pb-0.5', className)}
      {...props}
    />
  );
};

export const PageTabsList: FC<ComponentProps<typeof TabsList>> = ({ className, ...props }) => {
  return <TabsList variant="line" className={cn('min-w-0 flex-1 justify-start pb-1', className)} {...props} />;
};

export const PageTabsTrigger: FC<ComponentProps<typeof TabsTrigger>> = ({ className, ...props }) => {
  return <TabsTrigger className={cn('flex-none px-2 text-custom-13', className)} {...props} />;
};

export const PageTabsActions: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('flex shrink-0 items-center gap-1', className)} {...props} />;
};

export const PageTabsActionLabel: FC<ComponentProps<'span'>> = ({ className, ...props }) => {
  return <span className={cn('@max-md/page-tabs:sr-only', className)} {...props} />;
};
