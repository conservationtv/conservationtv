import type { ComponentProps, FC } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

/**
 * The brand's mark and its name set side by side, as the public site sets them. Its parts size it, each where it is
 * placed:
 *
 *   <BrandLockup>
 *     <BrandMark className="h-6" />
 *     <BrandName className="text-lg" />
 *   </BrandLockup>
 */
export const BrandLockup: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('flex items-center gap-2', className)} {...props} />;
};

/** The brand's name, in its weight and tracking; a size from where it is placed. */
export const BrandName: FC<ComponentProps<'span'>> = ({ className, ...props }) => {
  return (
    <span className={cn('leading-none font-semibold tracking-tight', className)} {...props}>
      conservation.tv
    </span>
  );
};
