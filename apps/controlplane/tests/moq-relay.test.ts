import type { GrantExchangeV1Output as Grant } from '@conservationtv/controlplane-sdk/versions';
import { CONSUMER_NAMESPACE, exampleGrant, grants, moqSessions, relayLinks } from '@conservationtv/gatekeeper/testing';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { type GatekeeperServer, startGatekeeper } from './support/gatekeeper.ts';
import { type StartedRelay, startMoqCluster, startMoqRelay } from './support/relays.ts';

// moq-relay asks gatekeeper about every session. Its one-shot HTTP routes (`/announced`) are sessions too, so a plain
// HTTP client drives the full callout: relay → gatekeeper → grant or refusal → relay's answer to the client.

/** The example grant's root, as the credential names it: beneath the consumer's namespace. */
const ROOM = `${CONSUMER_NAMESPACE}/app-a/t_92/room_71`;

/** The two relays the mesh test runs, as gatekeeper's peer list knows them: side by side, so their link costs 1. */
const PEERS = ['peer-a', 'peer-b'];
const gatekeeper: GatekeeperServer = await startGatekeeper(
  {
    MOQ_RELAYS: JSON.stringify(
      PEERS.map(node => ({ node, url: `https://${node}/`, latitude: 51.5, longitude: -0.1, capacity_kbps: 100_000 }))
    )
  },
  { internalNodes: PEERS }
);
const relay: StartedRelay = await startMoqRelay(gatekeeper);
/** A relay presenting the wrong relay key on its callbacks. */
const impostor: StartedRelay = await startMoqRelay(gatekeeper, 'f'.repeat(64));
afterAll(async () => {
  await impostor.stop();
  await relay.stop();
  await gatekeeper.stop();
});

beforeEach(async () => {
  await gatekeeper.reset();
});

/** Exchange a grant that may subscribe to the whole room, which `/announced` needs. */
function issueGrant(): Promise<Grant> {
  const grant = exampleGrant();
  grant.requested_capabilities.moq.subscribe = [''];
  return gatekeeper.exchange(grant);
}

const announced = (path: string, token?: string) =>
  fetch(`${relay.url}/announced/${path}${token === undefined ? '' : `?jwt=${token}`}`);

const connects = () => gatekeeper.callouts.filter(callout => JSON.parse(callout.body).event === 'connect');

describe('moq-relay auth callout', () => {
  it('admits a session presenting a gatekeeper-issued token', async () => {
    const { credentials } = await issueGrant();
    const response = await announced(ROOM, credentials.moq?.token);
    expect(response.status).toBe(200);
    expect(connects()).toEqual([expect.objectContaining({ path: '/relays/moq/admission', status: 200 })]);
    // The key travels as auth URL userinfo, which the relay sends as Basic credentials rather than in the URL.
    expect(connects()[0]?.headers.get('authorization')).toMatch(/^Basic /);
    expect(JSON.parse(connects()[0]?.body ?? '{}')).toMatchObject({ transport: 'http', path: `/${ROOM}` });
  });

  it('reports the end of the session it admitted', async () => {
    const { credentials } = await issueGrant();
    await announced(ROOM, credentials.moq?.token);
    await expect
      .poll(() => gatekeeper.callouts.map(callout => JSON.parse(callout.body).event))
      .toEqual(['connect', 'end']);
  });

  // The relay answers its client by the refusal's kind: a missing or unreadable credential as 401, a forbidden one as
  // 403, so a client can tell "present a credential" from "not with this one".
  const reasons = () => connects().map(callout => JSON.parse(callout.response || '{}').reason);

  it('refuses a session without a token as malformed', async () => {
    expect((await announced(ROOM)).status).toBe(401);
    expect(connects()).toEqual([expect.objectContaining({ status: 403 })]);
    expect(reasons()).toEqual(['malformed']);
  });

  it('refuses a token gatekeeper did not sign as forbidden', async () => {
    const { credentials } = await issueGrant();
    const [header, payload] = (credentials.moq?.token ?? '').split('.');
    expect((await announced(ROOM, `${header}.${payload}.c2lnbmF0dXJl`)).status).toBe(403);
    expect(connects()).toEqual([expect.objectContaining({ status: 403 })]);
    expect(reasons()).toEqual(['forbidden']);
  });

  it('refuses a path outside the token root as forbidden', async () => {
    const { credentials } = await issueGrant();
    expect((await announced('app-b/room', credentials.moq?.token)).status).toBe(403);
    // The requested root itself is outside the consumer's namespace.
    expect((await announced('app-a/t_92/room_71', credentials.moq?.token)).status).toBe(403);
  });

  it('refuses a token whose grant has been revoked as forbidden', async () => {
    const { grant_id, credentials } = await issueGrant();
    expect((await announced(ROOM, credentials.moq?.token)).status).toBe(200);
    await gatekeeper.database.database.update(grants).set({ revokedAt: new Date() }).where(eq(grants.id, grant_id));
    expect((await announced(ROOM, credentials.moq?.token)).status).toBe(403);
  });
});

describe('moq-relay without the relay key', () => {
  it('is refused even for a valid session token', async () => {
    const { credentials } = await issueGrant();
    const response = await fetch(`${impostor.url}/announced/${ROOM}?jwt=${credentials.moq?.token}`);
    expect(response.status).toBe(401);
    expect(connects()).toEqual([expect.objectContaining({ status: 401 })]);
  });
});

/** A peer as gatekeeper's list gives it. */
interface Peer {
  url: string;
  cost: number;
  token: string;
}

/** The lists `node` fetched, each as gatekeeper answered it. */
const listsOf = (node: string) =>
  gatekeeper.peerLists.filter(fetched => fetched.nodes[0] === node && fetched.status === 200);
const peersIn = (response: string): Peer[] => JSON.parse(response);

/** The callouts for the link into peer-b (a root session), of `event`. */
const linkCallouts = (event: string) =>
  gatekeeper.callouts
    .map(callout => ({ ...callout, request: JSON.parse(callout.body) }))
    .filter(({ request }) => request.node === 'peer-b' && request.path === '/' && request.event === event);

/** A JWT's claims, unverified: gatekeeper checks them, the test only reads them. */
const decodeJwt = (token: string) => JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString());

/** A credential as a SETUP or an in-band AUTH carries it. */
interface SetupToken {
  kind: number;
  value: string;
}
/** A callout request carrying a token. */
interface TokenCarrier {
  token: SetupToken;
}

/** The token a callout presented, decoded from its SETUP or in-band token. */
const presented = (request: TokenCarrier) => Buffer.from(request.token.value, 'base64url').toString();

describe('two real relays meshed by the peer list', () => {
  it('dial with a token signed for their link alone, recorded as the dialing relay, and renew it in band', async () => {
    const mesh = await startMoqCluster(gatekeeper, PEERS);
    try {
      // peer-a, first in name order, dials peer-b; peer-b dials nobody. Each names itself twice: by fleet's
      // `?node=<machine id>`, then by the `cluster.node` URL moq-relay appends.
      await expect.poll(() => listsOf('peer-a').length, { timeout: 60_000 }).toBeGreaterThan(0);
      await expect.poll(() => listsOf('peer-b').length, { timeout: 60_000 }).toBeGreaterThan(0);
      const [listed] = listsOf('peer-a');
      expect(listed!.nodes).toEqual(['peer-a', 'https://peer-a/']);
      const [toB] = peersIn(listed!.response);
      expect(peersIn(listed!.response)).toEqual([{ url: 'https://peer-b/', cost: 1, token: expect.any(String) }]);
      expect(peersIn(listsOf('peer-b')[0]!.response)).toEqual([]);
      expect(decodeJwt(toB!.token)).toMatchObject({ use: 'peer', from: 'peer-a', to: 'peer-b' });

      // The link connects on peer-b with that token in its SETUP, and is granted as a cluster link.
      await expect.poll(() => linkCallouts('connect').length, { timeout: 60_000 }).toBeGreaterThan(0);
      const [connect] = linkCallouts('connect');
      expect(connect!.status).toBe(200);
      expect(connect!.request.token.kind).toBe(0);
      expect(connect!.request.query ?? null).toBeNull();
      expect(connect!.request.tls ?? null).toBeNull();
      expect(presented(connect!.request)).toBe(toB!.token);
      expect(JSON.parse(connect!.response)).toMatchObject({
        publish: [''],
        subscribe: [''],
        tier: 'cluster',
        link: 'peer'
      });
      const sessions = await gatekeeper.database.database
        .select({ subject: moqSessions.subject, kind: moqSessions.kind })
        .from(moqSessions)
        .where(and(eq(moqSessions.node, 'peer-b'), eq(moqSessions.path, '/')));
      expect(sessions).toEqual([{ subject: 'relay:peer-a', kind: 'peer' }]);

      // Gatekeeper reads the link from peer-a's /nodes.
      const link = and(eq(relayLinks.dialer, 'peer-a'), eq(relayLinks.peer, 'peer-b'));
      await expect
        .poll(
          async () => {
            await gatekeeper.scheduled();
            const [row] = await gatekeeper.database.database.select().from(relayLinks).where(link);
            return row?.connected;
          },
          { timeout: 30_000, interval: 1_000 }
        )
        .toBe(true);

      // With less than 20 minutes of the token left, the list hands out the next, which peer-a presents in band on
      // the same session: the link is not redialed.
      await gatekeeper.database.database
        .update(relayLinks)
        .set({ tokenExpiresAt: new Date(Date.now() + 10 * 60_000) })
        .where(link);
      await expect.poll(() => linkCallouts('attach').length, { timeout: 150_000, interval: 1_000 }).toBeGreaterThan(0);
      const [attach] = linkCallouts('attach');
      expect(attach!.status).toBe(200);
      expect(attach!.request.id).toBe(connect!.request.id);
      expect(presented(attach!.request)).not.toBe(toB!.token);
      expect(decodeJwt(presented(attach!.request))).toMatchObject({ use: 'peer', from: 'peer-a', to: 'peer-b' });
      expect(JSON.parse(attach!.response)).toMatchObject({ tier: 'cluster', link: 'peer' });
      expect(linkCallouts('connect')).toHaveLength(1);
    } finally {
      await mesh.stop();
    }
  }, 300_000);
});
