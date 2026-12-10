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
// Each link is priced by its role, never by which relay answers: the placed relay is always cost 1 and the standby
// always 100, and a placed relay that is down stays in the list at cost 1, so the CLI redials it with backoff and its
// routes win again once it is back. Pricing by position would re-price the one link still carrying media on a
// failover (100 → 1), and both links on a recovery. Only the standby moves: to the next other relay that answers,
// when it goes down. It stays while it answers, even once a relay ahead of it comes back: with the placed relay down,
// it is the link carrying the media, and swapping it would drop the only live route.
//
// A relay that reads its token from the URL's path (`tokenIn: 'path'`, the Cloudflare gateway) is held alone: its URL
// is its credential, so it has no standby, and a renewal there is a new URL. Being alone, it is the first that answers.

/** The cost of the link a CLI was placed on: every relay routes through it while it stands. */
export const PRIMARY_COST = 1;
/** The cost of the standby link: taken only once the primary's route is gone. */
export const STANDBY_COST = 100;

/** Which relays answer, as far as choosing a CLI's pair goes (relays.ts). */
export interface PeerReach {
  ranked(connection: Relayed): string[];
  down(relay: string): boolean;
}

/** Each reach's standbys, by the relays a connection may dial: kept while they answer (`standbyOf`). */
const keptStandbys = new WeakMap<PeerReach, Map<string, string>>();

/** Where a CLI dials: the relay it holds first and the token admitting it there, and the URL of its standby. */
export interface PeerDialing extends RelayDialing {
  /** The standby relay's URL at the same path, admitted by the same token; none for a relay held alone. */
  standby?: string;
}

/**
 * Where a CLI dials for `connection`: the relay it was placed on, whether or not it answers, and the first of its others
 * that does as its standby; one that does not only when none does. A relay that reads its token from the path is held
 * alone, and is then the first that answers.
 */
export function peerDialing(connection: MoqDial & Relayed, reach: PeerReach): PeerDialing {
  if (connection.tokenIn === 'path') {
    return relayDial(reach.ranked(connection)[0] ?? connection.relay, connection);
  }
  const dialing = relayDial(connection.relay, connection);
  const standby = standbyOf(connection, reach);
  return standby === undefined ? dialing : { ...dialing, standby: relayDial(standby, connection).connect };
}

/**
 * The standby beside the relay `connection` is placed on: while the placed relay is down, the standby already carrying
 * the media stays as long as it answers; once the placed relay is back (or on a fresh start), the first other relay
 * that answers (`ranked`) stands by, or one that does not when none does.
 */
function standbyOf(connection: Relayed, reach: PeerReach): string | undefined {
  const ranked = reach.ranked(connection);
  const key = JSON.stringify([connection.relay, ...(connection.fallbacks ?? [])]);
  const kept = keptStandbys.get(reach) ?? new Map<string, string>();
  keptStandbys.set(reach, kept);
  const current = kept.get(key);
  if (
    reach.down(connection.relay) &&
    current !== undefined &&
    current !== connection.relay &&
    ranked.includes(current) &&
    !reach.down(current)
  ) {
    return current;
  }
  const next = ranked.find(relay => relay !== connection.relay);
  if (next === undefined || reach.down(next)) kept.delete(key);
  else kept.set(key, next);
  return next;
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
 * Where an OBS input's moq CLI reads: the relay it reads from, whether or not it answers, and the first of the others
 * that does as its standby, so a relay losing the broadcast, or going, moves the read rather than ending it (a reader
 * held on one relay exits there). A read whose token is in its URL is held alone.
 */
export function readerPeers(read: PeerRead, reach: PeerReach): RelayEntry[] {
  const token = read.token ?? '';
  if (read.token === undefined) return [{ url: read.url, cost: PRIMARY_COST, token, upstream: true }];
  const urls = new Map([read.url, ...read.fallbacks].map(url => [relayAt(url), url]));
  const [relay = relayAt(read.url), ...fallbacks] = urls.keys();
  const standby = standbyOf({ relay, fallbacks }, reach);
  const standbyUrl = standby === undefined ? undefined : urls.get(standby);
  return peerEntries({ connect: read.url, token, ...(standbyUrl !== undefined && { standby: standbyUrl }) });
}

/** The relay a URL dials, as the studio API names it: the URL without its path or token. */
export function relayAt(url: string): string {
  return new URL('/', url).href;
}
