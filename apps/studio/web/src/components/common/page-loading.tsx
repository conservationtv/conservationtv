import type { FC } from 'react';
import { motion } from 'motion/react';
import { Spinner } from '@conservationtv/ui/components/spinner';
import { cn } from '@conservationtv/ui/lib/utils';

const QUIET_SECONDS = 0.4;

export interface PageLoadingProps {
  className?: string;
}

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
