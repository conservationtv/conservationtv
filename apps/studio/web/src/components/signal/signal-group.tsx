import { Children, cloneElement, createContext, use, type FC, type ReactElement, type ReactNode } from 'react';
import { AnimatePresence, motion, type HTMLMotionProps, type Variants } from 'motion/react';
import { cn } from '@conservationtv/ui/lib/utils';

import {
  SignalGroupContext,
  SignalItemContext,
  useSignalGroup,
  useSignalItem,
  useSignalOpen,
  useSignalStanding,
  useSignalStore,
  type SignalGroupContextValue
} from '@/components/signal/signal-context';
import { item, members, raisedMembers, spring } from '@/components/signal/signal-motion';
import { Appear, Caret, Swap } from '@/components/signal/signal-presence';
import { PRESSABLE, pressable } from '@/components/signal/signal-press';
import type { SignalThingProps } from '@/components/signal/signal-things';

export interface SignalGroupProps extends HTMLMotionProps<'div'> {
  id: string;
  open?: boolean;
  children?: ReactNode;
}

export const SignalGroup: FC<SignalGroupProps> = ({ id, open: fixed, className, children, ...props }) => {
  const parent = use(SignalGroupContext);
  const depth = parent ? parent.depth + 1 : 0;
  const store = useSignalStore();
  const chosen = useSignalOpen(id, depth);
  const isItem = useSignalItem();
  const group: SignalGroupContextValue = {
    id,
    depth,
    open: fixed ?? chosen,
    toggle: fixed === undefined ? () => store.trigger.toggle({ depth, id }) : undefined
  };
  return (
    <SignalGroupContext value={group}>
      <SignalItemContext value={false}>
        <motion.div
          variants={isItem ? item : undefined}
          layout={isItem ? 'position' : undefined}
          transition={{ layout: spring }}
          className={cn('flex flex-col', className)}
          {...props}
        >
          {children}
        </motion.div>
      </SignalItemContext>
    </SignalGroupContext>
  );
};

interface SignalGroupTriggerTarget {
  onClick?: () => void;
  'aria-expanded'?: boolean | 'true' | 'false';
}

export interface SignalGroupTriggerProps {
  render: ReactElement<SignalGroupTriggerTarget>;
  children: ReactNode;
}

export const SignalGroupTrigger: FC<SignalGroupTriggerProps> = ({ render, children }) => {
  const group = useSignalGroup();
  return cloneElement(render, { onClick: group.toggle, 'aria-expanded': group.open }, children);
};

export const SignalGroupCaret: FC = () => {
  const group = useSignalGroup();
  return <Caret open={group.open} />;
};

export interface SignalGroupShutProps {
  className?: string;
  children: ReactNode;
}

export const SignalGroupShut: FC<SignalGroupShutProps> = ({ className, children }) => {
  const group = useSignalGroup();
  return (
    <Appear when={!group.open} className={className}>
      {children}
    </Appear>
  );
};

export interface SignalGroupNoteProps extends SignalThingProps {
  tone?: 'default' | 'destructive';
  /** What it says; a change of words swaps in place. */
  children: string;
}

export const SignalGroupNote: FC<SignalGroupNoteProps> = ({
  tone = 'default',
  children,
  onClick,
  onKeyDown,
  ...props
}) => {
  const group = useSignalGroup();
  const standing = useSignalStanding(group.id);
  return (
    <div className="flex pl-5.5">
      <div
        {...props}
        {...pressable(onClick, onKeyDown)}
        className={cn(
          'flex min-w-0 rounded-sm text-custom-11 transition-opacity duration-200',
          tone === 'destructive' ? 'text-destructive' : 'text-muted-foreground',
          onClick && [PRESSABLE, 'hover:text-foreground'],
          standing.dimmed && 'opacity-25'
        )}
      >
        <Swap id={children} className="truncate">
          {children}
        </Swap>
      </div>
    </div>
  );
};

export interface SignalGroupContentProps {
  variant?: 'plain' | 'raised';
  className?: string;
  children: ReactNode;
}

interface MembersProps extends SignalGroupContentProps {
  shown: boolean;
}

const Members: FC<MembersProps> = ({ shown, variant = 'plain', className, children }) => {
  const raised = variant === 'raised';
  return (
    <SignalItemContext value>
      <AnimatePresence initial={false}>
        {shown && (
          <motion.div
            key="members"
            className={raised ? '-mx-2' : cn('flex flex-col', className)}
            style={{ overflow: 'clip' }}
            variants={raised ? raisedMembers : members}
            initial="shut"
            animate="open"
            exit="shut"
            transition={spring}
          >
            {raised ? (
              <div className={cn('flex flex-col gap-1.5 px-2 pt-1.5 pb-2', className)}>{children}</div>
            ) : (
              children
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </SignalItemContext>
  );
};

export const SignalGroupContent: FC<SignalGroupContentProps> = props => {
  const group = useSignalGroup();
  return <Members shown={group.open} {...props} />;
};

/**
 * What's on show while the group is shut that has a place of its own once it's open, there only while it's shut: a
 * network's stopped cameras that are in its subgroups, say, which open into their subgroups instead. Put it before the
 * group's content, and give it nothing when there's nothing to show. A member of the group's own is no such thing:
 * that is one SignalGroupMember, kept (so it never leaves the page, and its links never let go of it).
 */
export const SignalGroupShutContent: FC<SignalGroupContentProps> = props => {
  const group = useSignalGroup();
  return <Members shown={!group.open && Children.count(props.children) > 0} {...props} />;
};

const MemberGapContext = createContext(0);

const memberGaps = { plain: 0, raised: 6 } satisfies Record<NonNullable<SignalGroupContentProps['variant']>, number>;

export const SignalGroupMembers: FC<SignalGroupContentProps> = ({ variant = 'plain', className, children }) => {
  return (
    <MemberGapContext value={memberGaps[variant]}>
      <SignalItemContext value>
        <div className={cn('flex flex-col', className)}>{children}</div>
      </SignalItemContext>
    </MemberGapContext>
  );
};

const member: Variants = {
  shut: { height: 0, opacity: 0, marginTop: 0, overflow: 'clip' },
  open: (gap: number) => ({
    height: 'auto',
    opacity: 1,
    marginTop: gap,
    transition: spring,
    transitionEnd: { overflow: 'visible' }
  })
};

export interface SignalGroupMemberProps {
  /** On show even while the group is shut: a camera that has stopped, say. */
  kept?: boolean;
  children: ReactNode;
}

/** One of a SignalGroupMembers: there while the group is open, or while it's kept. */
export const SignalGroupMember: FC<SignalGroupMemberProps> = ({ kept = false, children }) => {
  const group = useSignalGroup();
  const gap = use(MemberGapContext);
  return (
    <AnimatePresence initial={false}>
      {(group.open || kept) && (
        <motion.div
          key="member"
          className="-mx-2 px-2"
          transition={spring}
          custom={gap}
          variants={member}
          initial="shut"
          animate="open"
          exit="shut"
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
};
