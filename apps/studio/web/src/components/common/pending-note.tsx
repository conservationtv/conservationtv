import type { ComponentProps, FC } from 'react';
import { Spinner } from '@conservationtv/ui/components/spinner';
import { cn } from '@conservationtv/ui/lib/utils';

/**
 * A line saying what is being asked, in place of a part that waits on something slower than the page: an agent or a
 * camera asked over a peer-to-peer connection, or a read made only once something is opened. A Suspense fallback:
 *
 *   <Suspense fallback={<PendingNote>Asking the agent…</PendingNote>}>
 */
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
