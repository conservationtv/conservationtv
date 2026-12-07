import type { TargetAndTransition, Transition, Variants } from 'motion/react';

export const spring: Transition = { type: 'spring', duration: 0.45, bounce: 0.12 };
export const quick: Transition = { duration: 0.2, ease: [0.2, 0, 0, 1] };
export const tap: Transition = { type: 'spring', duration: 0.25, bounce: 0.3 };
export const pressed: TargetAndTransition = { scale: 0.985 };

export const intro = {
  step: 0.035,
  feeds: { delay: 0.45, duration: 0.75 },
  /** The broadcasts' links, on to the channels. */
  onward: { delay: 1.05, duration: 0.6 },
  ports: { delay: 0.8, duration: 0.5 },
  settledAfter: 1.8
};

export const arrival = {
  link: { delay: 0.15, duration: 0.5 },
  ports: { delay: 0.3, duration: 0.3 }
};

export const FOLLOW_MS = 1200;

export const item: Variants = {
  before: { opacity: 0, y: 8 },
  drawn: { opacity: 1, y: 0, transition: spring },
  shut: { opacity: 0, y: -6 },
  open: { opacity: 1, y: 0, transition: spring }
};

/** What plays `drawn`: its items come up a step apart, the first of them `order` steps in. */
export const drawing = (order: number, every = 1): Variants => ({
  drawn: { transition: { delayChildren: order * intro.step, staggerChildren: every * intro.step } }
});

export const members: Variants = {
  shut: { height: 0, opacity: 0 },
  open: { height: 'auto', opacity: 1, transition: { ...spring, staggerChildren: 0.03, delayChildren: 0.03 } }
};

export const raisedMembers: Variants = {
  shut: { ...members.shut, marginBottom: 0 },
  open: { ...members.open, marginBottom: -8 }
};

export const rail = {
  shut: { width: 0, marginLeft: -40, marginRight: -40, opacity: 0 },
  open: { width: 24, marginLeft: -32, marginRight: -32, opacity: 1 }
};
