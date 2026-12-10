import { moqStatsToken, moqToken } from '../gatekeeper/grants.ts';
import {
  type ConnectionAction,
  type ConnectionDelivery,
  HANG_BROADCAST,
  MOQ_CONNECTION_LIFETIME_SECONDS,
  provider,
  TRANSCODE_BROADCAST
} from './provider.ts';

// The built-in conservation.tv gateway: the MoQ relay gatekeeper names, which admits a connection by a token from
// gatekeeper (src/gatekeeper/grants.ts) scoped to the delivery's path.
//
// What is live there is what the relay has announced under the organisation's path: moq-relay answers
// `GET /announced/<prefix>?jwt=<token>` on its HTTP listener (the relay's own URL, where HTTPS and QUIC share a port),
// admitting the request as a session of its own, and replies with the active announcements beneath the token's root,
// one path per line, each relative to that root (moq-relay 0.17's `serve_announced`, rs/moq-relay/src/web.rs). A
// delivery is live while its publisher's broadcast, `<delivery>/live.hang`, is announced. Agents from before one
// broadcast carried a delivery announce what it was joined from beside it, which is not what is played.
//
// A delivery carrying made sizes is read from the broadcast `moq transcode` publishes beside it,
// `<delivery>/live.hang/transcode.hang`, which refers to every picture of the publisher's as well
// (src/topology/sizes.ts); a reader falls back to `live.hang` while that is not announced. Its liveness is still its
// publisher's: a transcoder waits for its source, so `transcode.hang` may stand while nothing is published.

/** How long the token that asks the relay what it has announced lasts: it is used at once, and only once. */
const ANNOUNCED_TOKEN_SECONDS = 60;

/** How long the relay has to answer what it has announced, before it is taken not to be able to say. */
const ANNOUNCED_TIMEOUT_MS = 3_000;

/** What the relay has announced beneath `root`, the token's: each path relative to it. Throws if it cannot say. */
async function announcedPaths(relay: string, root: string, token: string): Promise<Set<string>> {
  const base = relay.endsWith('/') ? relay : `${relay}/`;
  const url = new URL(`announced/${root}`, base);
  url.searchParams.set('jwt', token);
  const response = await fetch(url, { signal: AbortSignal.timeout(ANNOUNCED_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`The relay answered HTTP ${response.status} for what it has announced`);
  const body = await response.text();
  const lines = body.split('\n').map(line => line.trim().replace(/^\/+/u, ''));
  return new Set(lines.filter(line => line !== ''));
}

/** A credential from gatekeeper: the relay it is placed on, and the others that admit it. */
type MoqCredential = Awaited<ReturnType<typeof moqToken>>;

/** The other relays to try when the credential's own cannot be reached, as a connection names them; none with none. */
function fallbacksOf(credential: MoqCredential) {
  const fallbacks = (credential.fallbacks ?? []).map(fallback => fallback.relay);
  return fallbacks.length > 0 ? { fallbacks } : {};
}

/**
 * What is announced beneath the credential's root, as the first relay that answers says: the one it is placed on, then
 * the others, which hear every announcement in the cluster too. Throws what the last said if none can.
 */
async function announcedAnywhere(credential: MoqCredential): Promise<Set<string>> {
  const relays = [credential.relay, ...(credential.fallbacks ?? []).map(fallback => fallback.relay)];
  let failure: unknown = undefined;
  for (const relay of relays) {
    try {
      return await announcedPaths(relay, credential.root, credential.token);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

/**
 * The broadcast a caller is told of beneath a delivery's path: a publisher always publishes `live.hang`, and a reader
 * watches `live.hang/transcode.hang` for a delivery carrying made sizes, `live.hang` otherwise.
 */
export function connectedBroadcast(action: ConnectionAction, delivery: ConnectionDelivery): string {
  return action === 'read' && delivery.made === true ? TRANSCODE_BROADCAST : HANG_BROADCAST;
}

/** Whether `deliveryId` is live, among what is `announced`: its publisher's broadcast, or a route covering it. */
export function announcedLive(announced: ReadonlySet<string>, deliveryId: string): boolean {
  return announced.has(`${deliveryId}/${HANG_BROADCAST}`) || announced.has(deliveryId);
}

export const conservationtv = provider.builtin({
  name: 'conservation.tv',
  kind: 'moq-relay',
  ingest: ['moq'],
  egress: ['moq'],
  // No agent runs it, but an agent of the organisation's covers every delivery on it (the plan's `observer`,
  // src/configuration/plan/helpers.ts), reporting what the relays carry, so its health is reported as any other's.
  health: 'agent',
  connect: async request => {
    // Where the exposure or preview is broadcast: its own path within its organisation's, which gatekeeper places
    // beneath this deployment's namespace on the relay, so the credential's root is the path to dial.
    const path = `${request.organisationId}/${request.delivery.id}`;
    const kind = request.action === 'publish' ? 'publisher' : 'viewer';
    const credential = await moqToken(request.subject, path, kind, MOQ_CONNECTION_LIFETIME_SECONDS);
    return {
      protocol: 'moq',
      relay: credential.relay,
      path: credential.root,
      broadcast: connectedBroadcast(request.action, request.delivery),
      token: credential.token,
      expiresAt: credential.expires_at,
      ...fallbacksOf(credential)
    };
  },
  // Live while its publisher's broadcast is announced beneath the organisation's path, or a route covering it is.
  live: async request => {
    const credential = await moqToken(request.subject, request.organisationId, 'monitor', ANNOUNCED_TOKEN_SECONDS);
    const announced = await announcedAnywhere(credential);
    return Object.fromEntries(
      request.deliveryIds.map(deliveryId => [deliveryId, announcedLive(announced, deliveryId)])
    );
  },
  // The relays' stats for everything the organisation's exposures broadcast, beneath its path.
  stats: async request => {
    const credential = await moqStatsToken(request.subject, request.organisationId, MOQ_CONNECTION_LIFETIME_SECONDS);
    return {
      protocol: 'moq',
      relay: credential.relay,
      path: credential.root,
      token: credential.token,
      expiresAt: credential.expires_at,
      ...fallbacksOf(credential)
    };
  }
});
