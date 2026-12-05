import { useEnvironment } from '../env/env.ts';
import type { MoqRequest } from '../grants/grant.ts';

/** What a session is expected to carry: a publisher's media, a viewer's copy of it, a short check, or stats. */
export type SessionKind = 'publisher' | 'viewer' | 'monitor' | 'stats' | 'peer';

/** Kinds a tenant's concurrent-session quota counts: those that carry media. */
export const COUNTED_KINDS = ['publisher', 'viewer'] as const satisfies readonly SessionKind[];

/** The kind a MoQ capability's sessions are: as the consumer said, or by what it may do. */
export function kindOf(moq: MoqRequest): Exclude<SessionKind, 'peer'> {
  if (moq.stats) return 'stats';
  if (moq.kind !== undefined) return moq.kind;
  return moq.publish.length > 0 ? 'publisher' : 'viewer';
}

/** The load a session of this kind is expected to put on its relay, in kbit/s. Peers carry what their clients do. */
export function weightOf(kind: SessionKind): number {
  if (kind === 'peer') return 0;
  return useEnvironment().variables.MOQ_SESSION_WEIGHTS[kind];
}

/**
 * Whether a session over this transport holds load at all. The relay's one-shot HTTP routes (`/announced`, `/fetch`)
 * are admitted and ended within one request.
 */
export const holdsLoad = (transport: string) => transport !== 'http';
