import { useEffect, useState } from 'react';
// The public site's account menu doesn't suspend, so the page never waits on the session (approved exception).
// oxlint-disable-next-line no-restricted-imports
import { useQuery } from '@tanstack/react-query';

import type { Pins } from '@/lib/pins';
import { sessionQueryOptions } from '@/queries/session';
import { knownAccountsQueryOptions, pinListQueryOptions } from '@/queries/this-device';

/**
 * What the public site's account menu shows. Waiting is the session still loading for a browser that has signed in
 * before, so the sign-in button doesn't show only to be replaced; offline is a session request that failed, after
 * its retries.
 */
export type AccountMenuState = WaitingMenu | SignedOutMenu | OfflineMenu | SignedInMenu;

export interface WaitingMenu {
  status: 'waiting';
}

export interface SignedOutMenu {
  status: 'signed-out';
}

export interface OfflineMenu {
  status: 'offline';
}

export interface SignedInMenu {
  status: 'signed-in';
  /** The pages pinned to the app's rail on this browser. */
  pins: Pins;
}

/** How long a browser that has signed in before waits for its session before the sign-in button shows anyway. */
const SESSION_WAIT_MS = 800;

/** True until `ms` after the component mounts. Never ends during pre-rendering, where effects don't run. */
function useWithin(ms: number): boolean {
  const [within, setWithin] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setWithin(false), ms);
    return () => clearTimeout(timer);
  }, [ms]);
  return within;
}

/**
 * The account menu's state. Never suspends or throws, so the page shows straight away and still shows with the studio
 * API down.
 *
 * Signed in once the session and this browser's pins have loaded, and offline if the session request failed. Until
 * the session is known, a browser that no account has signed in on (src/lib/known-device.ts) is signed out straight
 * away, as it almost certainly is; one that has waits for the session, for up to SESSION_WAIT_MS, before showing the
 * sign-in button. Pre-rendered, nothing is known, so the page is built waiting.
 */
export function useAccountMenu(): AccountMenuState {
  const sessionQuery = useQuery(sessionQueryOptions());
  const knownAccountsQuery = useQuery(knownAccountsQueryOptions());
  const signedIn = Boolean(sessionQuery.data);
  const pinsQuery = useQuery({ ...pinListQueryOptions(), enabled: signedIn });
  const within = useWithin(SESSION_WAIT_MS);
  if (sessionQuery.isError) return { status: 'offline' };
  if (signedIn && pinsQuery.data) return { status: 'signed-in', pins: pinsQuery.data };
  if (signedIn) return { status: 'waiting' };
  const settled = sessionQuery.isSuccess && !signedIn;
  if (settled) return { status: 'signed-out' };
  const knownAccounts = knownAccountsQuery.data;
  if (!knownAccounts) return { status: 'waiting' };
  const expected = knownAccounts.length > 0;
  if (expected && within) return { status: 'waiting' };
  return { status: 'signed-out' };
}
