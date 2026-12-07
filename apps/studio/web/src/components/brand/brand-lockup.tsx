import type { ComponentProps, FC } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

export const BrandLockup: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('flex items-center gap-2', className)} {...props} />;
};

export const BrandName: FC<ComponentProps<'span'>> = ({ className, ...props }) => {
  return (
    <span className={cn('leading-none font-semibold tracking-tight', className)} {...props}>
      conservation.tv
    </span>
  );
};
