import { describe, expect, it } from 'vitest';
import { peerEntries, PRIMARY_COST, publisherPeers, readerPeers, STANDBY_COST } from '../src/gateway/streams/peers.ts';
import type { Relayed } from '../src/relays.ts';

// Where a long-lived moq CLI dials: two relays at once, both `upstream`, the placed one cheap and its standby dear.

const LDN = 'https://ldn.example/';
const AMS = 'https://ams.example/';
const NYC = 'https://nyc.example/';

/** Which relays answer: those not in `down`, in the connection's order, then those in it. */
function reachOf(...down: string[]) {
  return {
    ranked({ relay, fallbacks = [] }: Relayed) {
      const candidates = [relay, ...fallbacks];
      return [...candidates.filter(one => !down.includes(one)), ...candidates.filter(one => down.includes(one))];
    },
    down(relay: string) {
      return down.includes(relay);
    }
  };
}

const connection = { relay: LDN, fallbacks: [AMS, NYC], path: 'test/org/delivery', token: 'jwt' };

describe("a publisher's relays", () => {
  it('are the placed relay at cost 1 and the first other at cost 100, both upstream, the token beside each URL', () => {
    expect(PRIMARY_COST).toBe(1);
    expect(STANDBY_COST).toBe(100);
    expect(publisherPeers(connection, reachOf())).toEqual([
      { url: 'https://ldn.example/test/org/delivery', cost: 1, token: 'jwt', upstream: true },
      { url: 'https://ams.example/test/org/delivery', cost: 100, token: 'jwt', upstream: true }
    ]);
  });

  it('keep the placed relay at cost 1 while it is down, and take the next other that answers as the standby', () => {
    expect(publisherPeers(connection, reachOf(LDN)).map(peer => [peer.url, peer.cost])).toEqual([
      ['https://ldn.example/test/org/delivery', 1],
      ['https://ams.example/test/org/delivery', 100]
    ]);
    expect(publisherPeers(connection, reachOf(AMS)).map(peer => [peer.url, peer.cost])).toEqual([
      ['https://ldn.example/test/org/delivery', 1],
      ['https://nyc.example/test/org/delivery', 100]
    ]);
    expect(publisherPeers(connection, reachOf(LDN, AMS)).map(peer => [peer.url, peer.cost])).toEqual([
      ['https://ldn.example/test/org/delivery', 1],
      ['https://nyc.example/test/org/delivery', 100]
    ]);
  });

  it('never re-price the surviving link through a failover and a recovery', () => {
    const costs = (...down: string[]) =>
      new Map(publisherPeers(connection, reachOf(...down)).map(peer => [peer.url, peer.cost]));
    const standby = 'https://ams.example/test/org/delivery';
    for (const down of [[], [LDN], []]) expect(costs(...down).get(standby)).toBe(STANDBY_COST);
  });

  it('keep the standby carrying the media while it answers, though a relay ahead of it comes back', () => {
    const down: string[] = [];
    // One reach throughout, as the agent has: what it says answers changes under it.
    const live = { ranked: (c: Relayed) => reachOf(...down).ranked(c), down: (relay: string) => down.includes(relay) };
    const standby = () => publisherPeers(connection, live)[1]?.url;
    expect(standby()).toBe('https://ams.example/test/org/delivery');
    // The placed relay and the first standby go: New York carries the media.
    down.push(LDN, AMS);
    expect(standby()).toBe('https://nyc.example/test/org/delivery');
    // Amsterdam comes back, London still down: New York stays.
    down.splice(down.indexOf(AMS), 1);
    expect(standby()).toBe('https://nyc.example/test/org/delivery');
    // A renewal of the same connection keeps it too.
    expect(publisherPeers({ ...connection, token: 'renewed' }, live)[1]?.url).toBe(
      'https://nyc.example/test/org/delivery'
    );
    // Once London recovers and carries media again, the idle standby returns to the nearer Amsterdam.
    down.splice(down.indexOf(LDN), 1);
    expect(standby()).toBe('https://ams.example/test/org/delivery');
    // Dropping London and Amsterdam again picks New York; once New York goes, Amsterdam stands by if back.
    down.push(LDN, AMS);
    expect(standby()).toBe('https://nyc.example/test/org/delivery');
    down.splice(down.indexOf(AMS), 1);
    down.push(NYC);
    expect(standby()).toBe('https://ams.example/test/org/delivery');
  });

  it('fall back to relays that are down when none other answers, and to the one alone when there is no other', () => {
    expect(publisherPeers(connection, reachOf(LDN, AMS, NYC)).map(peer => peer.url)).toEqual([
      'https://ldn.example/test/org/delivery',
      'https://ams.example/test/org/delivery'
    ]);
    expect(publisherPeers(connection, reachOf(AMS, NYC)).map(peer => peer.url)).toEqual([
      'https://ldn.example/test/org/delivery',
      'https://ams.example/test/org/delivery'
    ]);
    expect(publisherPeers({ ...connection, fallbacks: [] }, reachOf(LDN))).toEqual([
      { url: 'https://ldn.example/test/org/delivery', cost: 1, token: 'jwt', upstream: true }
    ]);
  });

  it('are one relay, its token in the URL and none beside it, where the relay reads its token from the path', () => {
    expect(publisherPeers({ ...connection, tokenIn: 'path' }, reachOf())).toEqual([
      { url: 'https://ldn.example/test/org/delivery/jwt', cost: 1, token: '', upstream: true }
    ]);
    expect(publisherPeers({ ...connection, tokenIn: 'path' }, reachOf(LDN))).toEqual([
      { url: 'https://ams.example/test/org/delivery/jwt', cost: 1, token: '', upstream: true }
    ]);
  });

  it('as a spec carries them: its standby beside it, or none', () => {
    const dialing = { connect: 'https://ldn.example/a', token: 'jwt', standby: 'https://ams.example/a' };
    expect(peerEntries(dialing)).toEqual([
      { url: 'https://ldn.example/a', cost: 1, token: 'jwt', upstream: true },
      { url: 'https://ams.example/a', cost: 100, token: 'jwt', upstream: true }
    ]);
    expect(peerEntries({ connect: 'https://ldn.example/a/jwt' })).toEqual([
      { url: 'https://ldn.example/a/jwt', cost: 1, token: '', upstream: true }
    ]);
  });
});

describe("an OBS input's relays", () => {
  const read = {
    url: 'https://ldn.example/test/org/e1',
    token: 'jwt',
    fallbacks: ['https://ams.example/test/org/e1', 'https://nyc.example/test/org/e1']
  };

  it('are the relay it reads from at cost 1 and the next that answers at cost 100, both upstream', () => {
    expect(readerPeers(read, reachOf())).toEqual([
      { url: 'https://ldn.example/test/org/e1', cost: 1, token: 'jwt', upstream: true },
      { url: 'https://ams.example/test/org/e1', cost: 100, token: 'jwt', upstream: true }
    ]);
    expect(readerPeers(read, reachOf(AMS)).map(peer => peer.url)).toEqual([
      'https://ldn.example/test/org/e1',
      'https://nyc.example/test/org/e1'
    ]);
    expect(readerPeers(read, reachOf(LDN)).map(peer => [peer.url, peer.cost])).toEqual([
      ['https://ldn.example/test/org/e1', 1],
      ['https://ams.example/test/org/e1', 100]
    ]);
    expect(readerPeers(read, reachOf(LDN, AMS, NYC)).map(peer => peer.url)).toEqual([
      'https://ldn.example/test/org/e1',
      'https://ams.example/test/org/e1'
    ]);
  });

  it('are the one URL, held alone, for a read whose token is in it', () => {
    const { token: _token, ...inPath } = { ...read, url: 'https://gateway.example/test/e1/jwt' };
    expect(readerPeers(inPath, reachOf())).toEqual([
      { url: 'https://gateway.example/test/e1/jwt', cost: 1, token: '', upstream: true }
    ]);
  });
});
