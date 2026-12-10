import { createStore } from '@conservationtv/store';
import { getLogger } from '@logtape/logtape';

// Which MoQ relay to dial. A connection the studio API hands out names the relay gatekeeper placed it on, and the
// others that admit its token (`fallbacks`), in the order to try them. Nothing the agent runs moves by itself: the moq
// CLI dials the one URL it was started with, again and again. So the agent asks each relay it was named whether it
// answers (`GET /health` on the relay's HTTP listener, which shares its address with QUIC), every `PROBE_EVERY_MS`, and
// takes one that has not answered `DOWN_AFTER` times running to be down: what dials it is then given the next that
// answers, and stays there until the connection is asked for again, rather than going back the moment the first
// recovers, which would be a second gap. Whoever dials is told when a relay goes down or comes back (`onChange`). A moq
// CLI the agent runs holds two relays at once instead (`ranked`, gateway/streams/peers.ts), and is told the pair again
// whenever one goes down or comes back, so it moves without restarting; `choose` is for what dials one URL.

const logger = getLogger(['agent', 'relays']);

/** How often each relay is asked whether it answers, and how long it has to. */
const PROBE_EVERY_MS = 5_000;
const PROBE_TIMEOUT_MS = 3_000;

/** How many asks running a relay leaves unanswered before it is taken to be down. */
const DOWN_AFTER = 2;

/** How long after a relay was last chosen from it is still asked, unless it is held. */
const FORGET_AFTER_MS = 5 * 60_000;

/** A connection to a MoQ relay, as the studio API hands one out: the relay, and the others to try. */
export interface Relayed {
  relay: string;
  fallbacks?: string[];
}

/** A relay being asked: how many asks running it has left unanswered, and when it was last chosen from. */
interface Probed {
  failures: number;
  wantedAt: number;
}

/** Whether `relay` answers at all: any HTTP answer says its listener is up. */
async function answers(relay: string): Promise<boolean> {
  try {
    await fetch(new URL('health', relay), { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return true;
  } catch {
    return false;
  }
}

/** Which of the relays the agent was named answer, and so which each connection dials. */
export class RelayReach {
  private readonly relays = new Map<string, Probed>();
  private readonly listeners = new Set<() => void>();
  /** The relay each connection dials, once it has moved off the one it was placed on: by the connection itself. */
  private readonly moved = new WeakMap<Relayed, string>();
  /** The holds there are, each the relays it keeps asked whether or not they are chosen from. */
  private readonly holds = new Set<string[]>();
  private timer: NodeJS.Timeout | undefined = undefined;
  /** The leases whose credentials a relay refused as expired, by their IDs, until they are asked for again. */
  private readonly expiredLeases = new Set<string>();

  /**
   * A relay refused the credential kept under `lease` as expired (a moq CLI's status socket says so): it is asked for
   * again at once, rather than when it was due, and whoever asks is woken to (`onChange`).
   */
  expired(lease: string): void {
    this.expiredLeases.add(lease);
    logger.warn('A relay refused the credential for {lease} as expired, so it is asked for again', { lease });
    for (const listener of this.listeners) listener();
  }

  /** Whether the credential kept under `lease` was refused as expired since this was last asked. */
  takeExpired(lease: string): boolean {
    return this.expiredLeases.delete(lease);
  }

  /** Whether `relay` is taken to be down. One never asked is not. */
  down(relay: string): boolean {
    return (this.relays.get(relay)?.failures ?? 0) >= DOWN_AFTER;
  }

  /**
   * The relay to dial for `connection`: the one it is on while that answers, otherwise the first of its others that
   * does, kept from then on. The one it is on, when none does.
   */
  choose(connection: Relayed): string {
    const candidates = [connection.relay, ...(connection.fallbacks ?? [])];
    for (const relay of candidates) this.want(relay);
    const current = this.moved.get(connection) ?? connection.relay;
    if (!this.down(current)) return current;
    const next = candidates.find(relay => !this.down(relay));
    if (next === undefined) return current;
    this.moved.set(connection, next);
    return next;
  }

  /**
   * The relays `connection` may dial, those that answer first, each in the order the connection names them: what a
   * dual-homed moq CLI holds the first two of (gateway/streams/peers.ts). Each is asked from now on, as by `choose`, but
   * nothing is kept: the order follows the relays as they go down and come back.
   */
  ranked(connection: Relayed): string[] {
    const candidates = [connection.relay, ...(connection.fallbacks ?? [])];
    for (const relay of candidates) this.want(relay);
    return [...candidates.filter(relay => !this.down(relay)), ...candidates.filter(relay => this.down(relay))];
  }

  /**
   * Calls `listener` whenever a relay goes down or comes back, or refuses a credential as expired, until the returned
   * function is called.
   */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Keep asking `relays` until the returned function is called: for what stays on a relay long after it chose it, and
   * would otherwise not hear of it going down.
   */
  hold(relays: string[]): () => void {
    this.holds.add(relays);
    for (const relay of relays) this.want(relay);
    return () => this.holds.delete(relays);
  }

  /** Stop asking, for good: when the agent stops. */
  dispose(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.relays.clear();
  }

  /** Ask `relay` from now on, for as long as it keeps being chosen from. */
  private want(relay: string): void {
    const probed = this.relays.get(relay);
    if (probed === undefined) this.relays.set(relay, { failures: 0, wantedAt: Date.now() });
    else probed.wantedAt = Date.now();
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.probe(), PROBE_EVERY_MS);
    this.timer.unref();
  }

  /** Stop asking the relays neither chosen from lately nor held. */
  private forget(): void {
    const held = new Set([...this.holds].flat());
    const now = Date.now();
    for (const [relay, probed] of this.relays) {
      if (!held.has(relay) && now - probed.wantedAt > FORGET_AFTER_MS) this.relays.delete(relay);
    }
  }

  /** Ask every relay still wanted, and tell the listeners if any went down or came back. */
  private async probe(): Promise<void> {
    this.forget();
    const asked = [...this.relays.keys()];
    const results = await Promise.all(asked.map(async relay => ({ relay, up: await answers(relay) })));
    let changed = false;
    for (const { relay, up } of results) {
      // Each relay's count, and whether it crossed into or out of being down with this answer.
      const probed = this.relays.get(relay);
      if (probed === undefined) continue;
      const was = this.down(relay);
      probed.failures = up ? 0 : probed.failures + 1;
      if (was === this.down(relay)) continue;
      changed = true;
      if (was) logger.info('Relay {relay} answers again', { relay });
      else logger.warn('Relay {relay} does not answer: what dials it moves to another', { relay });
    }
    if (changed) for (const listener of this.listeners) listener();
  }
}

/** The agent's one view of which relays answer: supplied on start, read with `useRelayReach()`. */
export const [withRelayReach, useRelayReach] = createStore<RelayReach>('relayReach');

/** The relay to dial for `connection` now (`RelayReach.choose`). */
export function relayOf(connection: Relayed): string {
  const reach = useRelayReach();
  return reach.choose(connection);
}
