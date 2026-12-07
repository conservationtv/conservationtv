import type { Client, IrohSession } from '@conservationtv/studio-sdk';
import { getLogger } from '@logtape/logtape';

// Keeping the agent's endpoint leased on its relay. The relay asks gatekeeper whether to admit an endpoint only when it
// connects, and admits one holding a lease that has not expired. A connected endpoint outlives its lease, so nothing
// shows until its connection drops (the relay restarting, the network, the relay's name moving to another): it then
// reconnects with the lease it started with, and is refused until the agent restarts. So the agent asks for a new
// session halfway through each lease's life, leaving the other half for asking again when the studio API cannot be
// reached, and whenever the endpoint reconnects there is a lease to admit it.

const logger = getLogger(['agent', 'iroh']);

/** How far into a lease's life a new one is asked for. */
const RENEW_AT = 0.5;

/** The soonest a new lease is asked for, however short the last one. */
const MIN_RENEW_MS = 30_000;

/** How long after a failed ask it is made again, doubling each time up to the cap. */
const RETRY_MS = 15_000;
const RETRY_CAP_MS = 5 * 60_000;

/** Ask the studio API, signed as the agent's device, for an iroh session: its relay, and a lease on it. */
export async function requestIrohSession(studio: Client): Promise<IrohSession> {
  await studio.handshake();
  const session = await studio.irohSessions.create.v1();
  if (session instanceof Error) throw session;
  return session;
}

/** Renews the endpoint's lease on its relay before it expires, for as long as the agent serves. */
export class IrohLeaseRenewal {
  private timer: NodeJS.Timeout | undefined = undefined;
  private retryMs = RETRY_MS;
  private disposed = false;

  /**
   * Renew the lease `session` carries, and each one after it, asking `studio`. The endpoint stays on `relayUrl`, the
   * relay it was bound to, whatever a later session names.
   */
  constructor(
    private readonly studio: Client,
    private readonly relayUrl: string,
    session: IrohSession
  ) {
    this.scheduleRenewal(session);
  }

  /** Stop renewing. The lease held runs out by itself. */
  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private scheduleRenewal(session: IrohSession) {
    const expiresAt = Date.parse(session.lease.expiresAt);
    const lifetimeMs = expiresAt - Date.now();
    const delayMs = Math.max(MIN_RENEW_MS, lifetimeMs * RENEW_AT);
    this.schedule(delayMs, expiresAt);
  }

  private schedule(delayMs: number, expiresAt: number) {
    if (this.disposed) return;
    this.timer = setTimeout(() => void this.renew(expiresAt), delayMs);
    // Renewing is no reason for the process to stay up.
    this.timer.unref();
  }

  private async renew(expiresAt: number) {
    const session = await requestIrohSession(this.studio).catch((error: Error) => error);
    if (this.disposed) return;
    if (session instanceof Error) return this.retry(expiresAt, session);
    this.retryMs = RETRY_MS;
    // The endpoint is leased wherever the session says, but it is bound to the relay it started on.
    // TODO: Move it there (iroh's `insertRelay` and `removeRelay`), with the dialler, rather than waiting for a restart.
    if (session.relay.url !== this.relayUrl) {
      logger.warn('The studio API names the relay {relay}, but the endpoint stays on {current} until it restarts', {
        relay: session.relay.url,
        current: this.relayUrl
      });
    }
    logger.debug('Renewed the iroh lease until {expiresAt}', { expiresAt: session.lease.expiresAt });
    this.scheduleRenewal(session);
  }

  /** Ask again after a failed renewal, waiting twice as long as last time, up to the cap. */
  private retry(expiresAt: number, error: Error) {
    const expired = Date.now() >= expiresAt;
    logger.warn('The iroh lease could not be renewed, asking again in {seconds}s; it {state}: {error}', {
      seconds: this.retryMs / 1000,
      state: expired ? 'has expired, so a reconnect is refused' : `expires at ${new Date(expiresAt).toISOString()}`,
      error
    });
    const delayMs = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, RETRY_CAP_MS);
    this.schedule(delayMs, expiresAt);
  }
}
