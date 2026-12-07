import { createStore } from '@conservationtv/store';
import { getLogger } from '@logtape/logtape';

// Which MoQ relay to dial. A connection the studio API hands out names the relay gatekeeper placed it on, and the
// others that admit its token (`fallbacks`), in the order to try them. Nothing the agent runs moves by itself: the moq
// CLI dials the one URL it was started with, again and again. So the agent asks each relay it was named whether it
// answers (`GET /health` on the relay's HTTP listener, which shares its address with QUIC), every `PROBE_EVERY_MS`, and
// takes one that has not answered `DOWN_AFTER` times running to be down: what dials it is then given the next that
// answers, and stays there until the connection is asked for again, rather than going back the moment the first
// recovers, which would be a second gap. Whoever dials is told when a relay goes down or comes back (`onChange`).

const logger = getLogger(['agent', 'relays']);

const PROBE_EVERY_MS = 5_000;
const PROBE_TIMEOUT_MS = 3_000;

const DOWN_AFTER = 2;

const FORGET_AFTER_MS = 5 * 60_000;

export interface Relayed {
  relay: string;
  fallbacks?: string[];
}

interface Probed {
  failures: number;
  wantedAt: number;
}

async function answers(relay: string): Promise<boolean> {
  try {
    await fetch(new URL('health', relay), { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return true;
  } catch {
    return false;
  }
}

export class RelayReach {
  private readonly relays = new Map<string, Probed>();
  private readonly listeners = new Set<() => void>();
  private readonly moved = new WeakMap<Relayed, string>();
  private readonly holds = new Set<string[]>();
  private timer: NodeJS.Timeout | undefined = undefined;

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

  /** Calls `listener` whenever a relay goes down or comes back, until the returned function is called. */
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

  dispose(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.relays.clear();
  }

  private want(relay: string): void {
    const probed = this.relays.get(relay);
    if (probed === undefined) this.relays.set(relay, { failures: 0, wantedAt: Date.now() });
    else probed.wantedAt = Date.now();
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.probe(), PROBE_EVERY_MS);
    this.timer.unref();
  }

  private forget(): void {
    const held = new Set([...this.holds].flat());
    const now = Date.now();
    for (const [relay, probed] of this.relays) {
      if (!held.has(relay) && now - probed.wantedAt > FORGET_AFTER_MS) this.relays.delete(relay);
    }
  }

  private async probe(): Promise<void> {
    this.forget();
    const asked = [...this.relays.keys()];
    const results = await Promise.all(asked.map(async relay => ({ relay, up: await answers(relay) })));
    let changed = false;
    for (const { relay, up } of results) {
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

export function relayOf(connection: Relayed): string {
  const reach = useRelayReach();
  return reach.choose(connection);
}
