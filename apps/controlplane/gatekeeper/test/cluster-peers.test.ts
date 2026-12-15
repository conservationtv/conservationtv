import { GrantSchema, RefusalSchema } from '@moq/auth';
import { and, eq } from 'drizzle-orm';
import { base64url, decodeJwt, generateKeyPair, SignJWT } from 'jose';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { moqSessions, relayLinks, relayNodes } from '../src/db/schema.ts';
import { connectTestDatabase, MOQ_KEY_ID, MOQ_RELAY_TOKEN, startWorker } from './support/harness.ts';
import { exchanged, moqGrant, readJson, signedPeerToken } from './support/relay.ts';

// The mesh as gatekeeper serves and watches it: each relay's peer list (`GET /relays/moq/peers`, its
// `[cluster.api] url`), the per-link peer tokens in it and their admission at the callout, the links each relay reports
// on its internal `/nodes` (read by the scheduled run), and placement passing over a relay cut off from the rest or
// being drained. Relays are configured out of name order, so the list's order is gatekeeper's own.

const LONDON = { latitude: 51.51, longitude: -0.13 };
const AMSTERDAM = { latitude: 52.37, longitude: 4.9 };
const NEW_YORK = { latitude: 40.71, longitude: -74.01 };
const RELAYS = [
  { node: 'relay-c', url: 'https://relay-c.example/', ...NEW_YORK, capacity_kbps: 100_000 },
  { node: 'relay-a', url: 'https://relay-a.example/', ...LONDON, capacity_kbps: 100_000 },
  { node: 'relay-b', url: 'https://relay-b.example/', ...AMSTERDAM, capacity_kbps: 100_000 }
];

/** A peer as a relay's `/nodes` lists it. */
interface ListedNode {
  node: string;
  connections: Connection[];
  last_connected_seconds_ago?: number | null;
}
interface Connection {
  id: number;
  transport: string;
}
/** What a stand-in `/nodes` answers: a status, and a body when it is 200. */
interface NodesAnswer {
  status: number;
  nodes?: ListedNode[];
}

/** Each relay's `/nodes`, as a stand-in internal listener serves it at `/<node>/nodes`; anything else is a 404. */
const nodesOf = new Map<string, NodesAnswer>();
const internal: Server = createServer((request, response) => {
  // `/<node>/nodes` answers what the test set for the node; any other path, or a node with nothing set, is a 404.
  const [, node = '', path] = /^\/([^/]+)(\/.*)$/u.exec(request.url ?? '') ?? [];
  const answer: NodesAnswer = (path === '/nodes' ? nodesOf.get(node) : undefined) ?? { status: 404 };
  response.writeHead(answer.status, { 'content-type': 'application/json' });
  response.end(answer.status === 200 ? JSON.stringify({ nodes: answer.nodes ?? [] }) : undefined);
});
await new Promise<void>(resolve => internal.listen(0, '127.0.0.1', resolve));
const address = internal.address();
// eslint-disable-next-line anti-slop/no-runtime-typeof -- Node returns an address object, a Unix socket path, or null.
if (address === null || typeof address === 'string') throw new Error('The stand-in internal listener has no port');
const INTERNAL_URLS = RELAYS.map(relay => ({
  node: relay.node,
  url: `http://127.0.0.1:${String(address.port)}/${relay.node}/`
}));

const BINDINGS = {
  MOQ_RELAYS: JSON.stringify(RELAYS),
  MOQ_INTERNAL_URLS: JSON.stringify(INTERNAL_URLS),
  MOQ_REVALIDATE_SECONDS: '60'
};

const databaseUrl = inject('databaseUrl');
const database = connectTestDatabase(databaseUrl);
const worker = await startWorker({ connectionString: databaseUrl, bindings: BINDINGS });

beforeEach(async () => {
  await worker.restart(BINDINGS);
  await database.reset();
  nodesOf.clear();
});

afterAll(async () => {
  await worker.close();
  await database.close();
  await new Promise(resolve => internal.close(resolve));
});

/** The Authorization header moq-relay derives from `https://moq-relay:<key>@…` userinfo. */
const basic = (password: string) => `Basic ${btoa(`moq-relay:${password}`)}`;
const RELAY_AUTHORIZATION = basic(MOQ_RELAY_TOKEN);

/** A peer as the list gives it. */
interface Peer {
  url: string;
  cost: number;
  token: string;
}

/** Fetch a peer list as moq-relay does: `query` is the URL's, which the relay's own `node` is appended to. */
async function peerList(query: string, authorization = RELAY_AUTHORIZATION) {
  const headers = new Headers();
  // An empty one sends none.
  if (authorization !== '') headers.set('authorization', authorization);
  const response = await worker.request(`/relays/moq/peers?${query}`, { headers });
  const body = response.status === 200 ? await readJson<Peer[]>(response) : undefined;
  return { status: response.status, cacheControl: response.headers.get('cache-control'), body };
}

/** The peers `node` dials. */
async function peersOf(node: string): Promise<Peer[]> {
  const { status, body } = await peerList(`node=${node}`);
  expect(status).toBe(200);
  return body ?? [];
}

/** A peer session event, as moq-relay 0.22 posts it: the dialing relay's token presented on `node`'s listener. */
interface PeerEvent {
  node: string;
  token: string;
  id?: string;
  event?: 'connect' | 'attach' | 'revalidate';
  auth?: string;
  path?: string;
  transport?: string;
  /** Present the token as `?jwt=` rather than in SETUP. */
  inQuery?: boolean;
  /** For an attach: the token the session connected with, which `query` keeps. */
  first?: string;
}

/** A credential as a SETUP or an in-band AUTH carries it. */
interface SetupToken {
  kind: number;
  value: string;
}
const outOfBand = (token: string): SetupToken => ({ kind: 0, value: base64url.encode(token) });

/** A moq-auth request for a peer session, as moq-relay 0.22 posts it. */
interface PeerRequest {
  id: string;
  event: string;
  node: string;
  relay: string;
  transport: string;
  alpn: string;
  implementation: string;
  path: string;
  auth?: string;
  query?: string;
  token?: SetupToken;
}

/**
 * POST a peer session's event. The token rides in SETUP unless `inQuery`; an attach carries it in `token` while
 * `query` keeps the session's first.
 */
async function peerAdmission(peer: PeerEvent, authorization = RELAY_AUTHORIZATION) {
  const body: PeerRequest = {
    id: peer.id ?? 'peer',
    event: peer.event ?? 'connect',
    node: peer.node,
    relay: 'moq-relay/0.22.1',
    transport: peer.transport ?? 'webtransport',
    alpn: 'moq-lite-07',
    implementation: 'moq-net-rs/0.22.1',
    path: peer.path ?? '/'
  };
  if (peer.auth !== undefined) body.auth = peer.auth;
  if (peer.first !== undefined) body.query = `jwt=${peer.first}`;
  if (peer.inQuery) body.query = `jwt=${peer.token}`;
  else body.token = outOfBand(peer.token);
  const response = await worker.request('/relays/moq/admission', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

/** The refusal kind moq-relay reads from a 403, as moq-auth parses it. */
const refusalOf = (result: Answered) => RefusalSchema.parse(result.body).reason;

/** What a callout answered. */
interface Answered {
  body?: unknown;
}

/** What `admin.relays.drain` answers. */
interface Drained {
  node: string;
  draining_since: string | null;
}

/** Drain `node`, or stop draining it, as an administrator. */
async function drain(node: string, draining: boolean) {
  const response = await worker.request(`/admin/api/relays/${node}/drain`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ draining })
  });
  return { status: response.status, body: await readJson<Drained>(response) };
}

/** A relay as `admin.relays.list` lists it. */
interface RelayState {
  node: string;
  state: string;
  isolated: boolean;
  draining_since: string | null;
  links: RelayLink[];
}
/** One of a relay's links, as `admin.relays.list` lists it. */
interface RelayLink {
  node: string;
  direction: 'in' | 'out';
  connected: boolean | null;
}
/** What `admin.relays.list` answers. */
interface RelayList {
  relays: RelayState[];
}

async function relayStates(): Promise<Map<string, RelayState>> {
  const { relays } = await readJson<RelayList>(await worker.request('/admin/api/relays'));
  return new Map(relays.map(relay => [relay.node, relay]));
}

/** The relay a credential near `location` is placed on. */
async function placedNear(location: typeof LONDON): Promise<string> {
  const { status, body } = await exchanged(
    await worker.exchange(moqGrant('org-a/camera', { publish: true, location }))
  );
  expect(status).toBe(200);
  return body.credentials!.moq!.node;
}

/** Record what the dialer's `/nodes` said of a link, `secondsAgo`. */
async function observe(dialer: string, peer: string, connected: boolean, secondsAgo = 0) {
  await database.database
    .insert(relayLinks)
    .values({
      dialer,
      peer,
      token: 'issued',
      tokenExpiresAt: new Date(Date.now() + 3_600_000),
      connected,
      observedAt: new Date(Date.now() - secondsAgo * 1000)
    })
    .onConflictDoUpdate({
      target: [relayLinks.dialer, relayLinks.peer],
      set: { connected, observedAt: new Date(Date.now() - secondsAgo * 1000) }
    });
}

describe('the peer list', () => {
  it('requires the relay key, as the callout does', async () => {
    for (const authorization of ['', basic('wrong'), basic(''), `Bearer ${MOQ_RELAY_TOKEN}`]) {
      const { status, cacheControl } = await peerList('node=relay-a', authorization);
      expect(status).toBe(401);
      expect(cacheControl).toBe('no-store');
    }
  });

  it('lists every relay after the node in name order, cached privately for a minute', async () => {
    const { status, cacheControl, body } = await peerList('node=relay-a');
    expect(status).toBe(200);
    expect(cacheControl).toBe('private, max-age=60');
    expect(body?.map(peer => peer.url)).toEqual(['https://relay-b.example/', 'https://relay-c.example/']);
    expect((await peersOf('relay-b')).map(peer => peer.url)).toEqual(['https://relay-c.example/']);
    // The last relay dials nobody: the others dial it.
    expect(await peersOf('relay-c')).toEqual([]);
  });

  it('answers an empty list for a relay it does not know, so the relay runs alone', async () => {
    expect(await peerList('node=relay-z')).toMatchObject({ status: 200, body: [] });
    expect(await peerList('')).toMatchObject({ status: 200, body: [] });
  });

  it('finds the relay by the node moq-relay appends, its cluster.node URL, as well as by name', async () => {
    const urls = (peers: Peer[] | undefined) => peers?.map(peer => peer.url);
    const named = await peerList(`node=relay-b&node=${encodeURIComponent('https://relay-b.example/')}`);
    const byUrl = await peerList(`node=${encodeURIComponent('https://relay-b.example')}`);
    expect(urls(named.body)).toEqual(['https://relay-c.example/']);
    expect(urls(byUrl.body)).toEqual(['https://relay-c.example/']);
  });

  it('costs each link about one per 100 km, and never less than one', async () => {
    // London to Amsterdam is about 358 km, London to New York about 5570, Amsterdam to New York about 5860.
    expect((await peersOf('relay-a')).map(peer => peer.cost)).toEqual([4, 56]);
    expect((await peersOf('relay-b')).map(peer => peer.cost)).toEqual([59]);
    const near = RELAYS.map(relay => ({ ...relay, ...LONDON }));
    await worker.restart({ ...BINDINGS, MOQ_RELAYS: JSON.stringify(near) });
    expect((await peersOf('relay-a')).map(peer => peer.cost)).toEqual([1, 1]);
  });

  it('gives each link a token admitting its dialer to its peer alone, for an hour', async () => {
    const before = Math.floor(Date.now() / 1000);
    const [toB, toC] = await peersOf('relay-a');
    const claims = decodeJwt(toB!.token);
    expect(claims).toEqual({
      use: 'peer',
      from: 'relay-a',
      to: 'relay-b',
      iat: expect.any(Number),
      exp: expect.any(Number),
      jti: expect.stringMatching(/^lnk_/u)
    });
    expect(claims.exp! - claims.iat!).toBe(3600);
    expect(claims.iat).toBeGreaterThanOrEqual(before);
    expect(decodeJwt(toC!.token)).toMatchObject({ from: 'relay-a', to: 'relay-c' });
  });

  it('hands out the same token until less than 20 minutes of it remain, then a new one', async () => {
    /** The token relay-a's list hands out for its link to relay-b. */
    const tokenToB = async () => (await peersOf('relay-a'))[0]!.token;
    const first = await tokenToB();
    expect(await tokenToB()).toBe(first);
    const link = and(eq(relayLinks.dialer, 'relay-a'), eq(relayLinks.peer, 'relay-b'));
    const expiresIn = (minutes: number) =>
      database.database
        .update(relayLinks)
        .set({ tokenExpiresAt: new Date(Date.now() + minutes * 60_000) })
        .where(link);
    // With 21 minutes left it is still handed out.
    await expiresIn(21);
    expect(await tokenToB()).toBe(first);
    // With 19 left, it is replaced, and the new one is kept.
    await expiresIn(19);
    const renewed = await tokenToB();
    expect(renewed).not.toBe(first);
    expect(await tokenToB()).toBe(renewed);
    const [row] = await database.database.select().from(relayLinks).where(link);
    expect(row!.token).toBe(renewed);
    expect(row!.tokenExpiresAt.getTime()).toBeGreaterThan(Date.now() + 59 * 60_000);
  });

  it('quotes every link to or from a drained relay at 1000, until it is no longer drained', async () => {
    expect((await drain('relay-b', true)).status).toBe(200);
    expect((await peersOf('relay-a')).map(peer => peer.cost)).toEqual([1000, 56]);
    expect((await peersOf('relay-b')).map(peer => peer.cost)).toEqual([1000]);
    await drain('relay-b', false);
    expect((await peersOf('relay-a')).map(peer => peer.cost)).toEqual([4, 56]);
  });
});

describe('peer admission', () => {
  it('admits a listed token on its peer, over every transport a relay dials by, as a cluster link', async () => {
    const [toB] = await peersOf('relay-a');
    const expires = decodeJwt(toB!.token).exp;
    for (const transport of ['webtransport', 'quic', 'websocket']) {
      const result = await peerAdmission({ node: 'relay-b', token: toB!.token, transport, id: transport });
      expect(result).toEqual({
        status: 200,
        body: { publish: [''], subscribe: [''], expires, revalidate: 60, tier: 'cluster', link: 'peer' }
      });
      expect(GrantSchema.safeParse(result.body).success).toBe(true);
    }
    expect((await peerAdmission({ node: 'relay-b', token: toB!.token, inQuery: true })).status).toBe(200);
  });

  it('records the session as the dialing relay', async () => {
    const token = await signedPeerToken('relay-a', 'relay-c');
    expect((await peerAdmission({ node: 'relay-c', token, id: 'p1' })).status).toBe(200);
    expect((await peerAdmission({ node: 'relay-c', token, id: 'p1', event: 'revalidate' })).status).toBe(200);
    const rows = await database.database.select().from(moqSessions);
    expect(rows).toEqual([
      expect.objectContaining({ node: 'relay-c', id: 'p1', kind: 'peer', subject: 'relay:relay-a', weightKbps: 0 })
    ]);
  });

  it('refuses a token on any relay but the one it names', async () => {
    const token = await signedPeerToken('relay-a', 'relay-b');
    const result = await peerAdmission({ node: 'relay-c', token });
    expect(result).toMatchObject({ status: 403, body: { error_description: 'the peer token is for another relay' } });
    expect(refusalOf(result)).toBe('forbidden');
  });

  it('refuses a token for anything but a root peer session', async () => {
    const token = await signedPeerToken('relay-a', 'relay-b');
    for (const event of [{ path: '/test/org-a' }, { transport: 'http' }, { transport: 'iroh' }]) {
      expect(refusalOf(await peerAdmission({ node: 'relay-b', token, ...event }))).toBe('forbidden');
    }
  });

  it('refuses a token naming a relay that is not configured', async () => {
    for (const [from, to] of [
      ['relay-z', 'relay-b'],
      ['relay-a', 'relay-z']
    ] as const) {
      const token = await signedPeerToken(from, to);
      expect(refusalOf(await peerAdmission({ node: to, token }))).toBe('forbidden');
    }
  });

  it('refuses an expired token as expired, so the relay takes the next from its list', async () => {
    const token = await signedPeerToken('relay-a', 'relay-b', { expiresIn: -10 });
    expect(refusalOf(await peerAdmission({ node: 'relay-b', token }))).toBe('expired');
  });

  it('refuses a token gatekeeper did not sign, and one with claims it does not set', async () => {
    const { privateKey } = await generateKeyPair('ES256');
    const now = Math.floor(Date.now() / 1000);
    const forged = await new SignJWT({ use: 'peer', from: 'relay-a', to: 'relay-b' })
      .setProtectedHeader({ alg: 'ES256', kid: MOQ_KEY_ID, typ: 'JWT' })
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .setJti('lnk_forged')
      .sign(privateKey);
    expect(refusalOf(await peerAdmission({ node: 'relay-b', token: forged }))).toBe('forbidden');
    const widened = await signedPeerToken('relay-a', 'relay-b', { claims: { publish: ['**'] } });
    expect(refusalOf(await peerAdmission({ node: 'relay-b', token: widened }))).toBe('malformed');
  });

  it('requires the relay key on the callout', async () => {
    const token = await signedPeerToken('relay-a', 'relay-b');
    expect((await peerAdmission({ node: 'relay-b', token }, basic('wrong'))).status).toBe(401);
  });

  it('never gives a consumer token peer privileges, at the root or anywhere', async () => {
    const { body } = await exchanged(await worker.exchange(moqGrant('org-a/camera', { publish: true })));
    const token = body.credentials!.moq!.token;
    const result = await peerAdmission({ node: 'relay-b', token, path: `/${body.credentials!.moq!.root}` });
    expect(result.status).toBe(200);
    expect(result.body).not.toHaveProperty('link');
    // Its tenant's tier, never the relays' own.
    expect(result.body).toHaveProperty('tier', 'test/org-a');
  });

  it("renews a link's token in band with the same grant, and only with its own link's", async () => {
    const first = await signedPeerToken('relay-a', 'relay-c');
    const session = { node: 'relay-c', id: 'link', first };
    expect((await peerAdmission({ ...session, token: first })).status).toBe(200);
    const next = await signedPeerToken('relay-a', 'relay-c', { expiresIn: 7200 });
    const attached = await peerAdmission({ ...session, token: next, event: 'attach', auth: 'a1' });
    expect(attached).toMatchObject({
      status: 200,
      body: { publish: [''], subscribe: [''], tier: 'cluster', link: 'peer', expires: decodeJwt(next).exp }
    });
    const revalidated = await peerAdmission({ ...session, token: next, event: 'revalidate', auth: 'a1' });
    expect(revalidated.status).toBe(200);
    // Relay B's own token for relay C is for another link: it does not renew relay A's.
    const another = await signedPeerToken('relay-b', 'relay-c');
    const grafted = await peerAdmission({ ...session, token: another, event: 'attach', auth: 'a2' });
    expect(grafted).toMatchObject({
      status: 403,
      body: { error_description: "the peer token is not the session's to renew" }
    });
    // The session is still the one link, from relay A.
    expect(await database.database.select().from(moqSessions)).toEqual([
      expect.objectContaining({ id: 'link', subject: 'relay:relay-a', endedAt: null })
    ]);
  });
});

describe('link health and placement', () => {
  it("reads each relay's /nodes and records its links, by the peers' URLs", async () => {
    // The tokens the lists hand out are what make a link gatekeeper's to record.
    await peersOf('relay-a');
    await peersOf('relay-b');
    nodesOf.set('relay-a', {
      status: 200,
      nodes: [
        {
          node: 'https://relay-b.example/',
          connections: [{ id: 3, transport: 'webtransport' }],
          last_connected_seconds_ago: 12.5
        },
        { node: 'https://relay-c.example/', connections: [], last_connected_seconds_ago: null },
        { node: 'https://unknown.example/', connections: [{ id: 4, transport: 'quic' }], last_connected_seconds_ago: 1 }
      ]
    });
    // relay-b has not fetched its list yet: its one link is down. relay-c dials nobody, and has no listener here.
    nodesOf.set('relay-b', { status: 200, nodes: [] });
    const before = Date.now();
    await worker.scheduled();
    const rows = await database.database.select().from(relayLinks);
    const linkOf = (dialer: string, peer: string) => rows.find(row => row.dialer === dialer && row.peer === peer);
    expect(rows).toHaveLength(3);
    expect(linkOf('relay-a', 'relay-b')).toMatchObject({ connected: true, observedAt: expect.any(Date) });
    const connectedAt = linkOf('relay-a', 'relay-b')!.lastConnectedAt!.getTime();
    expect(connectedAt).toBeGreaterThanOrEqual(before - 13_000);
    expect(connectedAt).toBeLessThanOrEqual(Date.now() - 12_000);
    expect(linkOf('relay-a', 'relay-c')).toMatchObject({ connected: false, lastConnectedAt: null });
    expect(linkOf('relay-b', 'relay-c')).toMatchObject({ connected: false, observedAt: expect.any(Date) });
  });

  it('keeps what a relay last said of its links when its /nodes cannot be read', async () => {
    await peersOf('relay-a');
    await observe('relay-a', 'relay-b', true, 30);
    nodesOf.set('relay-a', { status: 500 });
    await worker.scheduled();
    const [row] = await database.database
      .select()
      .from(relayLinks)
      .where(and(eq(relayLinks.dialer, 'relay-a'), eq(relayLinks.peer, 'relay-b')));
    expect(row?.connected).toBe(true);
    expect(row!.observedAt!.getTime()).toBeLessThan(Date.now() - 29_000);
  });

  it('passes over a dialing relay whose every link is down, and lists it as isolated', async () => {
    expect(await placedNear(LONDON)).toBe('relay-a');
    await observe('relay-a', 'relay-b', false);
    await observe('relay-a', 'relay-c', false);
    await observe('relay-b', 'relay-c', true);
    expect(await placedNear(LONDON)).toBe('relay-b');
    const states = await relayStates();
    expect(states.get('relay-a')).toMatchObject({ state: 'isolated', isolated: true });
    expect(states.get('relay-a')?.links).toEqual([
      expect.objectContaining({ node: 'relay-b', direction: 'out', connected: false }),
      expect.objectContaining({ node: 'relay-c', direction: 'out', connected: false })
    ]);
    expect(states.get('relay-b')).toMatchObject({ state: 'ok', isolated: false });
    expect(states.get('relay-c')).toMatchObject({ state: 'ok', isolated: false });
  });

  it('judges the last relay in name order, which dials nobody, by the links dialed to it', async () => {
    expect(await placedNear(NEW_YORK)).toBe('relay-c');
    await observe('relay-a', 'relay-b', true);
    await observe('relay-a', 'relay-c', false);
    await observe('relay-b', 'relay-c', false);
    expect(await placedNear(NEW_YORK)).not.toBe('relay-c');
    const states = await relayStates();
    expect(states.get('relay-c')).toMatchObject({ state: 'isolated', isolated: true });
    expect(states.get('relay-c')?.links).toEqual([
      expect.objectContaining({ node: 'relay-a', direction: 'in', connected: false }),
      expect.objectContaining({ node: 'relay-b', direction: 'in', connected: false })
    ]);
    expect(states.get('relay-a')?.isolated).toBe(false);
    // One link up into it is enough.
    await observe('relay-b', 'relay-c', true);
    expect(await placedNear(NEW_YORK)).toBe('relay-c');
  });

  it("finds the last relay cut off from what the scheduled run reads of its peers' /nodes", async () => {
    await peersOf('relay-a');
    await peersOf('relay-b');
    const connected = (url: string): ListedNode => ({ node: url, connections: [{ id: 1, transport: 'webtransport' }] });
    const down = (url: string): ListedNode => ({ node: url, connections: [], last_connected_seconds_ago: 40 });
    nodesOf.set('relay-a', {
      status: 200,
      nodes: [connected('https://relay-b.example/'), down('https://relay-c.example/')]
    });
    nodesOf.set('relay-b', { status: 200, nodes: [down('https://relay-c.example/')] });
    await worker.scheduled();
    // The run could not read any relay's stats here, which takes them all to be down: only links are under test.
    await database.database.update(relayNodes).set({ unreadSince: null });
    expect((await relayStates()).get('relay-c')?.state).toBe('isolated');
    expect(await placedNear(NEW_YORK)).not.toBe('relay-c');
  });

  it('does not judge a relay by observations that have gone stale', async () => {
    await observe('relay-a', 'relay-b', false, 600);
    await observe('relay-a', 'relay-c', false, 600);
    expect(await placedNear(LONDON)).toBe('relay-a');
    expect((await relayStates()).get('relay-a')?.isolated).toBe(false);
  });

  it('never takes the only relay of a cluster to be cut off', async () => {
    await worker.restart({ ...BINDINGS, MOQ_RELAYS: JSON.stringify([RELAYS[1]]) });
    await observe('relay-a', 'relay-b', false);
    expect(await placedNear(LONDON)).toBe('relay-a');
  });
});

describe('draining a relay', () => {
  it('passes over a drained relay until it is no longer drained, and lists it as draining', async () => {
    expect(await placedNear(LONDON)).toBe('relay-a');
    const drained = await drain('relay-a', true);
    expect(drained).toEqual({ status: 200, body: { node: 'relay-a', draining_since: expect.any(String) } });
    expect(await placedNear(LONDON)).toBe('relay-b');
    expect((await relayStates()).get('relay-a')).toMatchObject({
      state: 'draining',
      draining_since: drained.body.draining_since
    });
    // Draining it again keeps when it started.
    await new Promise(resolve => setTimeout(resolve, 1_100));
    expect((await drain('relay-a', true)).body.draining_since).toBe(drained.body.draining_since);
    expect((await drain('relay-a', false)).body).toEqual({ node: 'relay-a', draining_since: null });
    expect(await placedNear(LONDON)).toBe('relay-a');
  });

  it('refuses to drain a relay it does not place on', async () => {
    const response = await worker.request('/admin/api/relays/relay-z/drain', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draining: true })
    });
    expect(response.status).toBe(404);
  });
});
