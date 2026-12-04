import type { FC } from 'react';
import { motion } from 'motion/react';
import { Spinner } from '@conservationtv/ui/components/spinner';
import { cn } from '@conservationtv/ui/lib/utils';

/** How long a load goes unremarked: most are over by then, and show nothing at all. */
const QUIET_SECONDS = 0.4;

export interface PageLoadingProps {
  className?: string;
}

/**
 * A page's part that waits on its data, as a Suspense fallback under the page's frame (its back link and header,
 * which need nothing): nothing for a moment, then a spinner fading in where the part will be. A page renders its
 * frame outside the boundary and its data inside it:
 *
 *   <Page>
 *     <PageHeader>…</PageHeader>
 *     <Suspense fallback={<PageLoading />}>
 *       <NetworkList />
 *     </Suspense>
 *   </Page>
 */
export const PageLoading: FC<PageLoadingProps> = ({ className }) => {
  return (
    <motion.div
      role="status"
      aria-label="Loading"
      className={cn('flex justify-center py-16', className)}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ delay: QUIET_SECONDS, duration: 0.2 }}
    >
      <Spinner aria-hidden="true" className="size-5 text-muted-foreground" />
    </motion.div>
  );
};
