import type { ComponentProps, FC } from 'react';
import { Spinner } from '@conservationtv/ui/components/spinner';
import { cn } from '@conservationtv/ui/lib/utils';

export const PendingNote: FC<ComponentProps<'p'>> = ({ className, children, ...props }) => {
  return (
    <p
      role="status"
      className={cn('flex items-center gap-2 text-custom-13 text-custom-text-secondary', className)}
      {...props}
    >
      <Spinner aria-hidden="true" className="size-3.5" />
      {children}
    </p>
  );
};
