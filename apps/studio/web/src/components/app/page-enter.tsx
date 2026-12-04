import type { FC, ReactNode } from 'react';
import { motion, type Transition } from 'motion/react';

// How a page arrives. Mounted under a key for its page (useOutletKey), so it plays once as the page takes its place and
// not again while the page stays. Root's MotionConfig drops the movement for anyone who has asked for reduced motion,
// leaving the fade.

const ENTER: Transition = { duration: 0.22, ease: [0.22, 1, 0.36, 1] };

export interface PageEnterProps {
  children: ReactNode;
}

/** A page easing into its place: fading in as it rises the last few pixels. */
export const PageEnter: FC<PageEnterProps> = ({ children }) => {
  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={ENTER}>
      {children}
    </motion.div>
  );
};
