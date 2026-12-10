import type { Relayed } from '../../relays.ts';
import { type MoqDial, relayDial, type RelayDialing } from '../../studio.ts';
import type { RelayEntry } from './sockets.ts';

// The relays a long-lived moq CLI holds at once (its `--relays-socket` list, sockets.ts): the one it was placed on,
// cheap, and the first other that admits its token, dear. Both links carry the same publisher identity (moq-lite-07),
// so every relay routes through the cheap one while it stands, and resumes from the dear one, from the first frame it
// lacks, the moment it goes: a crashed relay costs a viewer well under a second, not a restart and a new broadcast.
// The dear link carries nothing while the cheap one's route wins: a relay pulls a track only while someone downstream
// wants it, and prefers the cheaper route. Each entry is `upstream`, so its routes come only from the relay it names:
// a camera's uplink never carries relay-to-relay traffic while the mesh is split.
//
//   publisher ── cost 1 ──▶ relay A (placed) ◀──┐
//        └────── cost 100 ▶ relay B (standby) ─┘ mesh
//
// A relay that reads its token from the URL's path (`tokenIn: 'path'`, the Cloudflare gateway) is held alone: its URL
// is its credential, so it has no standby, and a renewal there is a new URL.

/** The cost of the link a CLI was placed on: every relay routes through it while it stands. */
export const PRIMARY_COST = 1;
/** The cost of the standby link: taken only once the primary's route is gone. */
export const STANDBY_COST = 100;

/** Which relays answer, as far as choosing a CLI's pair goes (relays.ts). */
export interface PeerReach {
  ranked(connection: Relayed): string[];
}

/** Where a CLI dials: the relay it holds first and the token admitting it there, and the URL of its standby. */
export interface PeerDialing extends RelayDialing {
  /** The standby relay's URL at the same path, admitted by the same token; none for a relay held alone. */
  standby?: string;
}

/**
 * Where a CLI dials for `connection`: the first of its relays that answers, and the next that does as its standby;
 * those that do not answer only when too few do. A relay that reads its token from the path is held alone.
 */
export function peerDialing(connection: MoqDial & Relayed, reach: PeerReach): PeerDialing {
  const [primary = connection.relay, standby] = reach.ranked(connection);
  const dialing = relayDial(primary, connection);
  if (connection.tokenIn === 'path' || standby === undefined) return dialing;
  return { ...dialing, standby: relayDial(standby, connection).connect };
}

/** The `--relays-socket` list for `dialing`: the primary at `PRIMARY_COST`, and its standby, if any, at `STANDBY_COST`. */
export function peerEntries(dialing: PeerDialing): RelayEntry[] {
  const token = dialing.token ?? '';
  const peers: RelayEntry[] = [{ url: dialing.connect, cost: PRIMARY_COST, token, upstream: true }];
  if (dialing.standby !== undefined) peers.push({ url: dialing.standby, cost: STANDBY_COST, token, upstream: true });
  return peers;
}

/** Where a publisher's moq CLI publishes `connection` (an exposure's, or a program preview's): a pair of relays. */
export function publisherPeers(connection: MoqDial & Relayed, reach: PeerReach): RelayEntry[] {
  return peerEntries(peerDialing(connection, reach));
}

/** A MoQ read as an OBS input holds it: the relay URL it reads from, its token, and the same URL at every other. */
export interface PeerRead {
  url: string;
  token?: string;
  fallbacks: string[];
}

/**
 * Where an OBS input's moq CLI reads: the relay it reads from while that answers and the next that does, so a relay
 * losing the broadcast, or going, moves the read rather than ending it (a reader held on one relay exits there). A read
 * whose token is in its URL is held alone.
 */
export function readerPeers(read: PeerRead, reach: PeerReach): RelayEntry[] {
  const token = read.token ?? '';
  if (read.token === undefined) return [{ url: read.url, cost: PRIMARY_COST, token, upstream: true }];
  const urls = new Map([read.url, ...read.fallbacks].map(url => [relayAt(url), url]));
  const [relay = relayAt(read.url), ...fallbacks] = urls.keys();
  const [primary, standby] = reach.ranked({ relay, fallbacks }).map(ranked => urls.get(ranked) ?? read.url);
  return peerEntries({ connect: primary ?? read.url, token, ...(standby !== undefined && { standby }) });
}

/** The relay a URL dials, as the studio API names it: the URL without its path or token. */
export function relayAt(url: string): string {
  return new URL('/', url).href;
}
