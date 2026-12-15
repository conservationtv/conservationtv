import type { FC, ReactNode } from 'react';
import { CaretRightIcon } from '@phosphor-icons/react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@conservationtv/ui/components/collapsible';
import { cn } from '@conservationtv/ui/lib/utils';

interface DisclosureProps {
  title: string;
  /** What is inside, shown beside the title while it is closed. */
  summary?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  className?: string;
  children: ReactNode;
}

/** A titled part that stays folded away until asked for: where the settings few people change are kept. */
export const Disclosure: FC<DisclosureProps> = ({ title, summary, open, onOpenChange, className, children }) => (
  <Collapsible open={open} onOpenChange={onOpenChange} className={cn('flex flex-col', className)}>
    <CollapsibleTrigger className="flex h-8 w-full items-center gap-1.5 rounded-md text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-custom-focus-ring">
      <CaretRightIcon className={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')} />
      <span className="shrink-0 font-medium">{title}</span>
      {!open && summary !== undefined && (
        <span className="min-w-0 flex-1 truncate text-muted-foreground/70">{summary}</span>
      )}
    </CollapsibleTrigger>
    <CollapsibleContent>{children}</CollapsibleContent>
  </Collapsible>
);
