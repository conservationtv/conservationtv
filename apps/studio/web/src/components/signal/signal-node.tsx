import type { ComponentProps, FC, ReactElement } from 'react';
import { motion } from 'motion/react';
import { cn } from '@conservationtv/ui/lib/utils';

import { StatusDot } from '@/components/common/status';
import {
  SignalItemContext,
  useSignalAnchor,
  useSignalItem,
  useSignalStanding,
  type SignalStanding
} from '@/components/signal/signal-context';
import { item, pressed, spring, tap } from '@/components/signal/signal-motion';
import { Swap } from '@/components/signal/signal-presence';
import { PRESSABLE, pressable } from '@/components/signal/signal-press';
import type { SignalStatus } from '@/components/signal/signal-system';

type NodeVariant = 'plain' | 'card' | 'pill';

export interface SignalNodeProps extends ComponentProps<'div'> {
  id: string;
  status?: SignalStatus;
  off?: boolean;
  variant?: NodeVariant;
}

const nodeVariants = {
  plain: 'py-0.5',
  card: 'rounded-lg border border-border bg-card px-3 py-2 shadow-[0_0_6px_0_var(--custom-surface-shadow)]',
  pill: 'h-8 rounded-lg border border-border bg-card px-3 shadow-[0_0_6px_0_var(--custom-surface-shadow)]'
} satisfies Record<NodeVariant, string>;

const pickedVariants = {
  plain: 'bg-muted',
  card: '!border-foreground/25 !bg-muted',
  pill: '!border-foreground/25 !bg-muted'
} satisfies Record<NodeVariant, string>;

function outlineOf(variant: NodeVariant, status: SignalStatus) {
  if (variant === 'plain') return false;
  if (status === 'failing') return 'border-dashed border-destructive bg-destructive-subtle shadow-none';
  if (status === 'affected') return 'border-dashed border-destructive/40 shadow-none';
  return status === 'degraded' && 'border-custom-warning/60';
}

interface NodeLook {
  variant: NodeVariant;
  status: SignalStatus;
  off: boolean;
  pressable: boolean;
  standing: SignalStanding;
  className: string | undefined;
}

function nodeClass({ variant, status, off, pressable: pressing, standing, className }: NodeLook) {
  return cn(
    'group/node relative flex w-full items-center gap-2 text-custom-13 whitespace-nowrap text-foreground transition-opacity',
    nodeVariants[variant],
    outlineOf(variant, status),
    status === 'affected' && 'text-destructive/60',
    off && 'border-dashed text-muted-foreground shadow-none',
    standing.dimmed && 'opacity-25',
    pressing && PRESSABLE,
    className,
    standing.picked && pickedVariants[variant]
  );
}

export const SignalNode: FC<SignalNodeProps> = ({
  id,
  status = 'ok',
  off = false,
  variant = 'plain',
  onClick,
  onKeyDown,
  className,
  ...props
}) => {
  const anchor = useSignalAnchor(id);
  const standing = useSignalStanding(id);
  const isItem = useSignalItem();
  const pressing = pressable(onClick, onKeyDown);
  const node = (
    <SignalItemContext value={false}>
      <div
        ref={anchor}
        data-status={status}
        data-variant={variant}
        data-off={off || undefined}
        className={nodeClass({ variant, status, off, pressable: onClick !== undefined, standing, className })}
        {...pressing}
        {...props}
      />
    </SignalItemContext>
  );
  return (
    <NodeBox pressable={onClick !== undefined} isItem={isItem}>
      {node}
    </NodeBox>
  );
};

interface NodeBoxProps {
  pressable: boolean;
  isItem: boolean;
  children: ReactElement;
}

const NodeBox: FC<NodeBoxProps> = ({ pressable: pressing, isItem, children }) => {
  if (!pressing && !isItem) return children;
  return (
    <motion.div
      variants={isItem ? item : undefined}
      layout={isItem ? 'position' : undefined}
      whileTap={pressing ? pressed : undefined}
      transition={{ ...tap, layout: spring }}
    >
      {children}
    </motion.div>
  );
};

export interface SignalNodeIconProps extends ComponentProps<'span'> {}

export const SignalNodeIcon: FC<SignalNodeIconProps> = ({ className, ...props }) => {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex shrink-0 items-center text-custom-icon-stream group-data-[status=failing]/node:text-destructive group-data-off/node:text-muted-foreground [&_svg]:size-4',
        className
      )}
      {...props}
    />
  );
};

export interface SignalNodeBodyProps extends ComponentProps<'div'> {}

export const SignalNodeBody: FC<SignalNodeBodyProps> = ({ className, ...props }) => {
  return <div className={cn('flex min-w-0 flex-1 flex-col gap-0.5', className)} {...props} />;
};

export interface SignalNodeTitleProps extends ComponentProps<'span'> {}

export const SignalNodeTitle: FC<SignalNodeTitleProps> = ({ className, ...props }) => {
  return <span className={cn('truncate group-data-[status=failing]/node:text-destructive', className)} {...props} />;
};

export interface SignalNodeMetaProps extends ComponentProps<'span'> {
  tone?: 'default' | 'warning' | 'destructive';
}

const metaTones = {
  default: 'text-custom-text-secondary',
  warning: 'text-custom-warning',
  destructive: 'text-destructive'
};

export const SignalNodeMeta: FC<SignalNodeMetaProps> = ({ tone = 'default', className, ...props }) => {
  return (
    <span
      className={cn(
        'flex items-center gap-1.5 text-custom-12 [&_svg]:size-3 [&_svg]:shrink-0',
        metaTones[tone],
        className
      )}
      {...props}
    />
  );
};

export interface SignalNodeFlagProps extends ComponentProps<'span'> {
  tone?: 'recording' | 'destructive';
}

const flagTones = {
  recording: 'text-custom-recording',
  destructive: 'text-destructive'
};

export const SignalNodeFlag: FC<SignalNodeFlagProps> = ({ tone = 'recording', className, children, ...props }) => {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-custom-10 font-semibold tracking-(--tracking-custom-label) uppercase',
        flagTones[tone],
        className
      )}
      {...props}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {children}
    </span>
  );
};

export interface SignalHealthDotProps extends ComponentProps<'span'> {
  status: SignalStatus;
}

/** Health as the app's status dot, with degraded in amber. */
export const SignalHealthDot: FC<SignalHealthDotProps> = ({ status, className, ...props }) => {
  if (status === 'degraded') {
    return (
      <span
        aria-hidden="true"
        className={cn('inline-block size-1.5 shrink-0 rounded-full bg-custom-warning', className)}
        {...props}
      />
    );
  }
  return <StatusDot status={status} className={className} {...props} />;
};

export interface SignalHealthProps {
  status: SignalStatus;
}

export const SignalHealth: FC<SignalHealthProps> = ({ status }) => {
  return (
    <Swap id={status} kind="pop">
      <SignalHealthDot status={status} />
    </Swap>
  );
};

export interface SignalDotsProps extends ComponentProps<'span'> {
  statuses: SignalStatus[];
}

export const SignalDots: FC<SignalDotsProps> = ({ statuses, className, ...props }) => {
  return (
    <span className={cn('flex flex-wrap items-center gap-1', className)} {...props}>
      {statuses.map((status, index) => (
        // eslint-disable-next-line react/no-array-index-key
        <SignalHealthDot key={index} status={status} className="size-2" />
      ))}
    </span>
  );
};

export interface SignalBarsProps extends ComponentProps<'span'> {
  level: 0 | 1 | 2 | 3;
  status: SignalStatus;
}

const barColours = {
  ok: 'bg-emerald-500',
  degraded: 'bg-custom-warning',
  failing: 'bg-destructive',
  affected: 'bg-destructive/40',
  unknown: 'bg-muted-foreground/40',
  idle: 'bg-muted-foreground/70',
  off: 'bg-muted-foreground/25'
} satisfies Record<SignalStatus, string>;

export const SignalBars: FC<SignalBarsProps> = ({ level, status, className, ...props }) => {
  return (
    <span aria-hidden="true" className={cn('inline-flex h-3 items-end gap-0.5', className)} {...props}>
      {[1, 2, 3].map(bar => (
        <span
          key={bar}
          className={cn('w-1 rounded-[1px]', bar <= level ? barColours[status] : 'bg-muted-foreground/15')}
          style={{ height: `${String(bar * 33)}%` }}
        />
      ))}
    </span>
  );
};

export interface SignalAspectProps extends ComponentProps<'span'> {
  width: number;
  height: number;
}

export const SignalAspect: FC<SignalAspectProps> = ({ width, height, className, ...props }) => {
  const scale = 18 / Math.max(width, height);
  return (
    <span aria-hidden="true" className={cn('flex size-5 shrink-0 items-center justify-center', className)} {...props}>
      <span
        className="rounded-[2px] border-[1.5px] border-current bg-current/15 text-custom-icon-stream group-data-off/node:text-muted-foreground group-data-[status=failing]/node:text-destructive"
        style={{ width: width * scale, height: height * scale }}
      />
    </span>
  );
};
