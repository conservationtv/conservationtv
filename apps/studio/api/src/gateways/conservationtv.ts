import { moqStatsToken, moqToken } from '../gatekeeper/grants.ts';
import { CONNECTION_LIFETIME_SECONDS, HANG_BROADCAST, provider } from './provider.ts';

// The built-in conservation.tv gateway: the MoQ relay gatekeeper names, which admits a connection by a token from
// gatekeeper (src/gatekeeper/grants.ts) scoped to the delivery's path.
//
// What is live there is what the relay has announced under the organisation's path: moq-relay answers
// `GET /announced/<prefix>?jwt=<token>` on its HTTP listener (the relay's own URL, where HTTPS and QUIC share a port),
// admitting the request as a session of its own, and replies with the active announcements beneath the token's root,
// one path per line, each relative to that root (moq-relay 0.17's `serve_announced`, rs/moq-relay/src/web.rs). A
// delivery is live while the broadcast readers watch, `<delivery>/live.hang`, is announced. Agents from before one
// broadcast carried a delivery announce what it was joined from beside it, which is not what is played.

const ANNOUNCED_TOKEN_SECONDS = 60;

const ANNOUNCED_TIMEOUT_MS = 3_000;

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

type MoqCredential = Awaited<ReturnType<typeof moqToken>>;

function fallbacksOf(credential: MoqCredential) {
  const fallbacks = (credential.fallbacks ?? []).map(fallback => fallback.relay);
  return fallbacks.length > 0 ? { fallbacks } : {};
}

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

export const conservationtv = provider.builtin({
  name: 'conservation.tv',
  kind: 'moq-relay',
  ingest: ['moq'],
  egress: ['moq'],
  health: 'agent',
  connect: async request => {
    const path = `${request.organisationId}/${request.delivery.id}`;
    const kind = request.action === 'publish' ? 'publisher' : 'viewer';
    const credential = await moqToken(request.subject, path, kind, CONNECTION_LIFETIME_SECONDS);
    return {
      protocol: 'moq',
      relay: credential.relay,
      path: credential.root,
      broadcast: HANG_BROADCAST,
      token: credential.token,
      expiresAt: credential.expires_at,
      ...fallbacksOf(credential)
    };
  },
  live: async request => {
    const credential = await moqToken(request.subject, request.organisationId, 'monitor', ANNOUNCED_TOKEN_SECONDS);
    const announced = await announcedAnywhere(credential);
    const live = (deliveryId: string) => announced.has(`${deliveryId}/${HANG_BROADCAST}`) || announced.has(deliveryId);
    return Object.fromEntries(request.deliveryIds.map(deliveryId => [deliveryId, live(deliveryId)]));
  },
  stats: async request => {
    const credential = await moqStatsToken(request.subject, request.organisationId, CONNECTION_LIFETIME_SECONDS);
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
