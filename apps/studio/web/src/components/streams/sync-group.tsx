import { useEffect, type FC, type ReactNode } from 'react';
import { useStore } from '@xstate/store-react';

import {
  SyncGroupStoreContext,
  syncGroupStoreConfig,
  type SyncGroupStore
} from '@/components/streams/sync-group-context';
import { RECOMPUTE_MS } from '@/components/streams/sync-group-delay';

// A grid of cameras that shows one moment (sync-group-context.ts): every player within plays at the delay the group
// reckons for it, every one the same distance behind capture.

export interface SyncGroupProps {
  children: ReactNode;
}

/** The players within show one moment of capture: each plays at the delay the group reckons for it. */
export const SyncGroup: FC<SyncGroupProps> = ({ children }) => {
  const store = useSyncGroupStore();
  return <SyncGroupStoreContext value={store}>{children}</SyncGroupStoreContext>;
};

/** A store for the group's lifetime, reckoning its delays every `RECOMPUTE_MS`. */
function useSyncGroupStore(): SyncGroupStore {
  const store = useStore(syncGroupStoreConfig);
  useEffect(() => {
    const timer = window.setInterval(() => {
      store.trigger.recomputed({ clocks: { now: Date.now(), perfNow: performance.now() } });
    }, RECOMPUTE_MS);
    return () => window.clearInterval(timer);
  }, [store]);
  return store;
}
