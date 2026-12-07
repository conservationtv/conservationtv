import { useRef, useState, type ComponentProps, type FC, type ReactNode } from 'react';
import { AnimatePresence, motion, type HTMLMotionProps } from 'motion/react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@conservationtv/ui/components/tooltip';
import { cn } from '@conservationtv/ui/lib/utils';

import {
  SignalColumnGapContext,
  SignalItemContext,
  SignalMapContext,
  useSettled,
  useSignalAnchor,
  useSignalColumnGap,
  useSignalItem,
  useSignalMap,
  type SignalMapContextValue
} from '@/components/signal/signal-context';
import { drawing, item, quick, rail, spring } from '@/components/signal/signal-motion';
import { PRESSABLE, pressable } from '@/components/signal/signal-press';
import type { SignalThingProps } from '@/components/signal/signal-things';

type AnchorRef = (element: HTMLElement | null) => (() => void) | undefined;

function useAnchors() {
  const [anchors] = useState(() => new Map<string, HTMLElement>());
  const [placed] = useState(() => new Map<string, HTMLElement[]>());
  const [refs] = useState(() => new Map<string, AnchorRef>());
  const [version, setVersion] = useState(0);
  const settle = (id: string) => {
    const latest = placed.get(id)?.at(-1);
    if (anchors.get(id) === latest) return;
    if (latest) anchors.set(id, latest);
    else anchors.delete(id);
    setVersion(count => count + 1);
  };
  const anchor = (id: string): AnchorRef => {
    const existing = refs.get(id);
    if (existing) return existing;
    const ref: AnchorRef = element => {
      if (!element) return undefined;
      placed.set(id, [...(placed.get(id) ?? []).filter(each => each !== element), element]);
      settle(id);
      // React calls this as this element leaves, in place of calling the ref with nothing.
      return () => {
        const rest = (placed.get(id) ?? []).filter(each => each !== element);
        if (rest.length > 0) placed.set(id, rest);
        else placed.delete(id);
        settle(id);
      };
    };
    refs.set(id, ref);
    return ref;
  };
  return { anchor, anchors, version };
}

export interface SignalMapProps extends ComponentProps<'div'> {}

export const SignalMap: FC<SignalMapProps> = ({ className, children, ...props }) => {
  const container = useRef<HTMLDivElement>(null);
  const { anchor, anchors, version } = useAnchors();
  const settled = useSettled();
  const value: SignalMapContextValue = { anchor, anchors, container, version, settled };
  return (
    <SignalMapContext value={value}>
      <div className="overflow-x-auto">
        <div ref={container} className={cn('relative flex min-w-max items-stretch gap-20', className)} {...props}>
          {children}
        </div>
      </div>
    </SignalMapContext>
  );
};

export interface SignalColumnProps extends ComponentProps<'section'> {}

export const SignalColumn: FC<SignalColumnProps> = ({ className, ...props }) => {
  return <section className={cn('relative z-10 flex shrink-0 flex-col gap-4', className)} {...props} />;
};

export interface SignalColumnHeaderProps extends ComponentProps<'header'> {}

export const SignalColumnHeader: FC<SignalColumnHeaderProps> = ({ className, ...props }) => {
  return (
    <header
      className={cn(
        'flex items-baseline gap-1.5 text-custom-10 font-semibold tracking-(--tracking-custom-label) text-muted-foreground uppercase',
        className
      )}
      {...props}
    />
  );
};

export interface SignalColumnCountProps extends ComponentProps<'span'> {}

/** How many, beside the column's name. */
export const SignalColumnCount: FC<SignalColumnCountProps> = ({ className, ...props }) => {
  return <span className={cn('font-normal text-muted-foreground', className)} {...props} />;
};

const columnGaps = { 3: 'gap-3', 4: 'gap-4', 5: 'gap-5' };

export interface SignalColumnContentProps extends HTMLMotionProps<'div'> {
  /** The space between its nodes, on the spacing scale. */
  gap?: keyof typeof columnGaps;
  order?: number;
  children?: ReactNode;
}

export const SignalColumnContent: FC<SignalColumnContentProps> = ({
  gap = 3,
  order = 0,
  className,
  children,
  ...props
}) => {
  return (
    <SignalColumnGapContext value={gap * 4}>
      <SignalItemContext value>
        <motion.div
          className={cn('flex flex-1 flex-col', columnGaps[gap], className)}
          variants={drawing(order)}
          initial="before"
          animate="drawn"
          {...props}
        >
          {children}
        </motion.div>
      </SignalItemContext>
    </SignalColumnGapContext>
  );
};

export interface SignalColumnItemProps {
  id: string;
  className?: string;
  children: ReactNode;
}

export const SignalColumnItem: FC<SignalColumnItemProps> = ({ id, className, children }) => {
  const isItem = useSignalItem();
  const { settled } = useSignalMap();
  return (
    <SignalItemContext value={false}>
      <motion.div
        layout="position"
        layoutId={`column-${id}`}
        variants={isItem ? item : undefined}
        initial={settled ? false : undefined}
        transition={{ layout: spring }}
        className={cn('flex flex-col', className)}
      >
        {children}
      </motion.div>
    </SignalItemContext>
  );
};

export interface SignalLaneProps extends HTMLMotionProps<'section'> {
  children?: ReactNode;
}

export const SignalLane: FC<SignalLaneProps> = ({ className, style, children, ...props }) => {
  const isItem = useSignalItem();
  const { settled } = useSignalMap();
  const gap = useSignalColumnGap();
  return (
    <SignalItemContext value>
      <motion.section
        variants={isItem ? item : undefined}
        initial={settled ? false : undefined}
        style={{ gap, ...style }}
        className={cn('flex flex-col', className)}
        {...props}
      >
        {children}
        <motion.div
          aria-hidden
          layout="position"
          className="h-px bg-border"
          initial={settled ? { opacity: 0 } : false}
          animate={{ opacity: 1 }}
          transition={{ ...quick, layout: spring }}
        />
      </motion.section>
    </SignalItemContext>
  );
};

export interface SignalLaneHeaderProps extends HTMLMotionProps<'header'> {}

export const SignalLaneHeader: FC<SignalLaneHeaderProps> = ({ className, ...props }) => {
  return (
    <motion.header
      layout="position"
      transition={{ layout: spring }}
      className={cn(
        'flex items-baseline gap-1.5 text-custom-10 font-semibold tracking-(--tracking-custom-label) text-destructive uppercase',
        className
      )}
      {...props}
    />
  );
};

export interface SignalRailsProps {
  children: ReactNode;
}

export const SignalRails: FC<SignalRailsProps> = ({ children }) => {
  return <AnimatePresence initial>{children}</AnimatePresence>;
};

export interface SignalRailProps extends HTMLMotionProps<'section'> {
  id: string;
  gather?: 'left' | 'right';
  /**
   * How many steps lower than the first rail's its gathered links meet it: one more for each rail side by side, so
   * links bound for one rail pass clear of the points on the next instead of through them.
   */
  step?: number;
  permanent?: boolean;
  children?: ReactNode;
}

export const SignalRail: FC<SignalRailProps> = ({
  id,
  gather,
  step = 0,
  permanent = false,
  className,
  children,
  ...props
}) => {
  const anchor = useSignalAnchor(id);
  return (
    <motion.section
      className={cn('-mx-8 flex w-6 shrink-0 flex-col items-center gap-4', className)}
      initial={permanent ? { ...rail.open, opacity: 0 } : rail.shut}
      animate={rail.open}
      exit={rail.shut}
      transition={spring}
      {...props}
    >
      {children}
      <div
        ref={anchor}
        data-gather={gather}
        data-step={step}
        className="w-0 flex-1 border-l border-dashed border-border"
      />
    </motion.section>
  );
};

export interface SignalRailHeadProps extends SignalThingProps {
  label: string;
  children: ReactNode;
}

/**
 * A rail's head: an icon, and its name on hover. Takes a thing's props (useSignalThing), and is pressable while they
 * have a click to do.
 */
export const SignalRailHead: FC<SignalRailHeadProps> = ({ label, children, onClick, onKeyDown, ...props }) => {
  return (
    <Tooltip>
      <TooltipTrigger
        aria-label={label}
        className={cn(
          'relative z-10 flex h-[15px] items-center rounded-sm text-muted-foreground hover:text-foreground [&_svg]:size-4',
          onClick && PRESSABLE
        )}
        render={<div tabIndex={0} {...props} {...pressable(onClick, onKeyDown)} />}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
};

export interface SignalJoinProps extends ComponentProps<'div'> {
  id: string;
  lifted?: boolean;
}

export const SignalJoin: FC<SignalJoinProps> = ({ id, lifted, className, ...props }) => {
  const anchor = useSignalAnchor(id);
  return (
    <div
      ref={anchor}
      aria-hidden
      data-lifted={lifted || undefined}
      className={cn('pointer-events-none absolute size-0', className)}
      {...props}
    />
  );
};
