import type { ComponentProps, FC } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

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

export const TableFrame: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('overflow-hidden rounded-lg border border-border', className)} {...props} />;
};

export const EmptyRow: FC<ComponentProps<'p'>> = ({ className, ...props }) => {
  return <p className={cn('px-3 py-6 text-center text-custom-13 text-custom-text-secondary', className)} {...props} />;
};

export const Muted: FC<ComponentProps<'span'>> = ({ className, ...props }) => {
  return <span className={cn('text-custom-text-secondary', className)} {...props} />;
};

export const Code: FC<ComponentProps<'code'>> = ({ className, ...props }) => {
  return <code className={cn('font-mono text-[0.6875rem]', className)} {...props} />;
};
