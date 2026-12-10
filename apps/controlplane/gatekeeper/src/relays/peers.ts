import { and, eq } from 'drizzle-orm';
import { relayLinks } from '../db/schema.ts';
import type { MoqRelay } from '../env/config.ts';
import { useEnvironment } from '../env/env.ts';
import { PEER_RENEW_BEFORE_SECONDS, signPeerToken } from '../moq/peer-tokens.ts';
import { drainingNodes } from '../placement/load.ts';
import { distanceKm } from '../placement/place.ts';

// The MoQ relays' mesh, as gatekeeper serves it: each relay fetches its peers from `GET /relays/moq/peers` (its
// `[cluster.api] url`) and dials them, re-checking the list as its `Cache-Control` says. Each pair of relays has one
// link, dialed by the one first in name order, so every relay's configuration is the same in shape and adding a relay
// changes only the lists, never another relay's files.

/** A peer as moq-relay's `[cluster.api]` list reads it: where to dial, what the link costs, and what to present. */
export interface Peer {
  url: string;
  cost: number;
  token: string;
}

/** What a link to or from a draining relay costs: more than any route through the rest of the mesh. */
export const DRAINING_LINK_COST = 1000;

/** The relays in name order: the order links are dialed in. */
export const inNameOrder = (relays: readonly MoqRelay[]) => relays.toSorted((a, b) => a.node.localeCompare(b.node));

/** A relay as `linkCost` weighs it: where it is, and whether it is being drained. */
export interface LinkEnd extends Pick<MoqRelay, 'latitude' | 'longitude'> {
  drainingSince?: Date | null;
}

/**
 * What a link costs: about one per 100 km, never less than one (moq-lite-07 refuses zero), or `DRAINING_LINK_COST`
 * when either end is being drained, so routes through it lose to any other.
 */
export function linkCost(a: LinkEnd, b: LinkEnd): number {
  if (a.drainingSince != null || b.drainingSince != null) return DRAINING_LINK_COST;
  return Math.max(1, Math.round(distanceKm(a, b) / 100));
}

/**
 * The token `dialer` presents to `peer`: the one last issued for the link while more than `PEER_RENEW_BEFORE_SECONDS`
 * of it remain, so the list does not change on every fetch (ES256 signatures are randomised); otherwise a new one,
 * kept for the next fetch. The dialer presents a new token in band, and the old one lapses.
 */
export async function peerToken(dialer: string, peer: string): Promise<string> {
  const environment = useEnvironment();
  const db = await environment.database();
  const renewAfter = new Date(environment.clock() + PEER_RENEW_BEFORE_SECONDS * 1000);
  const [link] = await db
    .select({ token: relayLinks.token, expiresAt: relayLinks.tokenExpiresAt })
    .from(relayLinks)
    .where(and(eq(relayLinks.dialer, dialer), eq(relayLinks.peer, peer)))
    .limit(1);
  if (link !== undefined && link.expiresAt.getTime() > renewAfter.getTime()) return link.token;
  const { token, expiresAt } = await signPeerToken(dialer, peer);
  const tokenExpiresAt = new Date(expiresAt * 1000);
  await db
    .insert(relayLinks)
    .values({ dialer, peer, token, tokenExpiresAt })
    .onConflictDoUpdate({ target: [relayLinks.dialer, relayLinks.peer], set: { token, tokenExpiresAt } });
  return token;
}

/**
 * The relays `node` dials: every configured relay after it in name order, so each pair has one link, each with what
 * the link costs and a token that admits `node` there, and only there. None for a relay gatekeeper does not know: it
 * runs alone rather than retrying a failure forever.
 */
export async function peersOf(node: string): Promise<Peer[]> {
  const relays = inNameOrder(useEnvironment().variables.MOQ_RELAYS);
  const self = relays.find(relay => relay.node === node);
  if (self === undefined) return [];
  const after = relays.filter(relay => relay.node.localeCompare(node) > 0);
  if (after.length === 0) return [];
  const draining = await drainingNodes(await useEnvironment().database());
  const end = (relay: MoqRelay): LinkEnd => ({ ...relay, drainingSince: draining.get(relay.node) ?? null });
  const peers: Peer[] = [];
  for (const peer of after) {
    peers.push({ url: peer.url, cost: linkCost(end(self), end(peer)), token: await peerToken(node, peer.node) });
  }
  return peers;
}

/**
 * The relay a peer-list fetch is for. moq-relay appends its own `cluster.node` URL as a `node` query parameter, after
 * any its `api.url` carries, so the fetch may name it either way: by its node name, as fleet's URL does, or by its URL.
 */
export function relayNamed(names: readonly string[]): MoqRelay | undefined {
  const relays = useEnvironment().variables.MOQ_RELAYS;
  for (const name of names) {
    const byNode = relays.find(relay => relay.node === name);
    if (byNode !== undefined) return byNode;
    const byUrl = relays.find(relay => sameUrl(relay.url, name));
    if (byUrl !== undefined) return byUrl;
  }
  return undefined;
}

/** Whether two relay URLs name the same relay: the same origin and path, trailing slashes aside. */
export function sameUrl(a: string, b: string): boolean {
  try {
    const [left, right] = [new URL(a), new URL(b)];
    const path = (url: URL) => url.pathname.replace(/\/+$/u, '');
    return left.origin === right.origin && path(left) === path(right);
  } catch {
    return false;
  }
}
