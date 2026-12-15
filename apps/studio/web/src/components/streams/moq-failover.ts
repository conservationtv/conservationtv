import type { Net } from '@moq/watch';

// Dual-homed relay selection and combined status for `MoqPlayer` (moq-player.tsx): the primary connection carries the
// broadcast while up (higher origin priority), and the standby connection stays warm on the first fallback relay so a
// relay crash resumes on the same publisher identity without redialing or flashing black.

/** Origin route priority of the primary connection: wins over `STANDBY_PRIORITY` while its route is present. */
export const PRIMARY_PRIORITY = 1;

/** Origin route priority of the standby connection: carries nothing while primary serves, takes over at once if it drops. */
export const STANDBY_PRIORITY = 0;

/** Ordered unique relay URLs the player may dial, the placed relay first. */
export function relayCandidates(url: string, fallbacks?: readonly string[]): string[] {
  const seen = new Set<string>([url]);
  const ordered = [url];
  for (const fallback of fallbacks ?? []) {
    if (seen.has(fallback)) continue;
    seen.add(fallback);
    ordered.push(fallback);
  }
  return ordered;
}

/**
 * The next distinct relay after `current` among `candidates` that is not `avoid`, wrapping round. Returns `undefined`
 * when no other candidate exists.
 */
export function nextRelay(
  candidates: readonly string[],
  current: string | undefined,
  avoid?: string
): string | undefined {
  if (candidates.length === 0) return undefined;
  const start = current === undefined ? -1 : candidates.indexOf(current);
  for (let step = 1; step <= candidates.length; step++) {
    const candidate = candidates[(start + step) % candidates.length];
    if (candidate !== undefined && candidate !== current && candidate !== avoid) return candidate;
  }
  return undefined;
}

/** Current primary and standby link state used to decide which relay `standby` should hold. */
export interface StandbySelectionState {
  candidates: readonly string[];
  primaryUrl: string | undefined;
  primaryStatus: Net.Connection.Status;
  standbyUrl: string | undefined;
}

/**
 * Which relay `standby` should hold alongside `primaryUrl`:
 * - None when there is no other relay in `candidates`.
 * - While `primary` is still moving onto the URL `standby` already serves (`primaryStatus !== 'connected'` and
 *   `standbyUrl === primaryUrl`), keep `standby` on it so the broadcast keeps playing through the handover.
 * - If `standby` already holds a distinct candidate, keep it (unless it is no longer a candidate).
 * - Otherwise, pick the first candidate distinct from `primaryUrl`.
 */
export function desiredStandbyUrl(state: StandbySelectionState): string | undefined {
  const { candidates, primaryUrl, primaryStatus, standbyUrl } = state;
  if (primaryUrl === undefined) return undefined;
  if (standbyUrl !== undefined && standbyUrl === primaryUrl && primaryStatus !== 'connected') {
    return standbyUrl;
  }
  if (standbyUrl !== undefined && standbyUrl !== primaryUrl && candidates.includes(standbyUrl)) {
    return standbyUrl;
  }
  return candidates.find(candidate => candidate !== primaryUrl);
}

/** Combined connection status across primary and standby: connected while either link is up. */
export function combinedConnectionStatus(
  primary: Net.Connection.Status,
  standby: Net.Connection.Status,
  standbyEnabled: boolean
): Net.Connection.Status {
  if (primary === 'connected' || (standbyEnabled && standby === 'connected')) return 'connected';
  if (primary === 'connecting' || (standbyEnabled && standby === 'connecting')) return 'connecting';
  return 'disconnected';
}

/** Initial wait before retrying a connection that stopped on a non-refusal dial failure. */
export const RETRY_STOPPED_MS = 5_000;

/** Maximum wait between retries of a stopped connection. */
export const RETRY_STOPPED_CAP_MS = 30_000;

/** Exponential backoff in milliseconds for the `attempt`-th (1-based) consecutive non-refusal dial failure. */
export function retryBackoffMs(attempt: number): number {
  const exponent = Math.max(attempt - 1, 0);
  return Math.min(RETRY_STOPPED_MS * 2 ** exponent, RETRY_STOPPED_CAP_MS);
}
