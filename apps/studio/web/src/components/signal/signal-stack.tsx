import type { ComponentProps, FC, ReactNode } from 'react';
import { motion, type HTMLMotionProps } from 'motion/react';
import { cn } from '@conservationtv/ui/lib/utils';

import { SignalItemContext, useSignalItem, useSignalStanding } from '@/components/signal/signal-context';
import { drawing, item } from '@/components/signal/signal-motion';
import { PRESSABLE, pressable } from '@/components/signal/signal-press';

export interface SignalStackProps extends HTMLMotionProps<'div'> {
  children?: ReactNode;
}

export const SignalStack: FC<SignalStackProps> = ({ className, children, ...props }) => {
  return (
    <SignalItemContext value>
      <motion.div
        className={cn('@container flex flex-col gap-3', className)}
        variants={drawing(0, 2)}
        initial="before"
        animate="drawn"
        {...props}
      >
        {children}
      </motion.div>
    </SignalItemContext>
  );
};

export interface SignalTierProps extends HTMLMotionProps<'section'> {
  children?: ReactNode;
}

export const SignalTier: FC<SignalTierProps> = ({ className, children, ...props }) => {
  const isItem = useSignalItem();
  return (
    <SignalItemContext value={false}>
      <motion.section variants={isItem ? item : undefined} className={cn('flex flex-col gap-2', className)} {...props}>
        {children}
      </motion.section>
    </SignalItemContext>
  );
};

export interface SignalTierHeaderProps extends ComponentProps<'header'> {}

/** The tier's label; anything else (an add button) goes at its end. */
export const SignalTierHeader: FC<SignalTierHeaderProps> = ({ className, ...props }) => {
  return <header className={cn('flex min-h-6 items-center gap-1.5', className)} {...props} />;
};

export interface SignalTierTitleProps extends ComponentProps<'h3'> {}

export const SignalTierTitle: FC<SignalTierTitleProps> = ({ className, ...props }) => {
  return (
    <h3
      className={cn(
        'text-custom-10 font-semibold tracking-(--tracking-custom-label) text-muted-foreground uppercase',
        className
      )}
      {...props}
    />
  );
};

export interface SignalListProps extends ComponentProps<'div'> {}

export const SignalList: FC<SignalListProps> = ({ className, ...props }) => {
  return (
    <div
      className={cn(
        'grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border bg-border [&>*]:min-w-0 [&>*]:bg-card',
        className
      )}
      {...props}
    />
  );
};

export interface SignalListItemProps extends ComponentProps<'div'> {
  id?: string;
  children?: ReactNode;
}

export const SignalListItem: FC<SignalListItemProps> = ({ id, onClick, onKeyDown, className, ...props }) => {
  const standing = useSignalStanding(id);
  const isItem = useSignalItem();
  const pressing = pressable(onClick, onKeyDown);
  const row = (
    <SignalItemContext value={false}>
      <div
        data-picked={standing.picked || undefined}
        className={cn(
          'flex min-h-11 items-center gap-3 px-3 py-2 text-custom-13 [&>*]:transition-opacity [&>[aria-hidden]]:text-muted-foreground',
          standing.picked && '!bg-muted',
          standing.dimmed && '[&>*]:opacity-35',
          className,
          onClick && PRESSABLE,
          'transition-colors duration-200'
        )}
        {...pressing}
        {...props}
      />
    </SignalItemContext>
  );
  return isItem ? <motion.div variants={item}>{row}</motion.div> : row;
};

export interface SignalListIconProps extends ComponentProps<'span'> {}

export const SignalListIcon: FC<SignalListIconProps> = ({ className, ...props }) => {
  return <span aria-hidden className={cn('[&_svg]:size-3.5', className)} {...props} />;
};

export interface SignalListTextProps extends ComponentProps<'div'> {}

export const SignalListText: FC<SignalListTextProps> = ({ className, ...props }) => {
  return <div className={cn('flex min-w-0 flex-1 flex-col', className)} {...props} />;
};

export interface SignalListNoteProps extends ComponentProps<'span'> {
  tone?: 'default' | 'destructive' | 'warning';
}

const noteTones = {
  default: 'text-muted-foreground',
  destructive: 'text-destructive',
  warning: 'text-custom-warning'
};

export const SignalListNote: FC<SignalListNoteProps> = ({ tone = 'default', className, ...props }) => {
  return <span className={cn('truncate text-custom-12', noteTones[tone], className)} {...props} />;
};

export interface SignalListTrailProps extends ComponentProps<'div'> {}

export const SignalListTrail: FC<SignalListTrailProps> = ({ className, ...props }) => {
  return (
    <div
      className={cn(
        'ml-auto flex shrink-0 items-center gap-2 text-custom-12 text-muted-foreground [&_svg]:size-3.5',
        className
      )}
      {...props}
    />
  );
};
