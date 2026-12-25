import { GrantSchema, RefusalSchema } from '@moq/auth';
import { and, eq, sql } from 'drizzle-orm';
import { base64url, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { grants, moqSessionCredentials, moqSessions, relayNodes } from '../src/db/schema.ts';
import { type SetupToken } from '../src/relays/moq.ts';
import { exampleGrant } from './support/consumer.ts';
import { connectTestDatabase, startWorker, MOQ_KEY_ID, MOQ_RELAY_TOKEN, MOQ_SIGNING_KEY } from './support/harness.ts';
import { type GrantExchangeResult, GrantExchangeResultSchema } from './support/responses.ts';

const databaseUrl = inject('databaseUrl');
const database = connectTestDatabase(databaseUrl);
const worker = await startWorker({ connectionString: databaseUrl });

beforeEach(async () => {
  await worker.restart({});
  await database.reset();
});

afterAll(async () => {
  await worker.close();
  await database.close();
});

async function exchange(expiresIn = 300, subject?: string): Promise<GrantExchangeResult> {
  const grant = exampleGrant();
  const response = await worker.exchange({ ...grant, subject: subject ?? grant.subject, expires_in: expiresIn });
  return GrantExchangeResultSchema.parse(await response.json());
}

async function moqToken(expiresIn = 300): Promise<string> {
  const { credentials } = await exchange(expiresIn);
  return credentials.moq?.token ?? '';
}

interface SessionEvent {
  id?: string;
  event?: 'connect' | 'attach' | 'revalidate' | 'end';
  path: string;
  query?: string;
  token?: SetupToken;
  auth?: string;
  transport?: string;
}

/** The Authorization header moq-relay derives from `https://moq-relay:<key>@…` userinfo. */
const basic = (password: string, username = 'moq-relay') => `Basic ${btoa(`${username}:${password}`)}`;
const RELAY_AUTHORIZATION = basic(MOQ_RELAY_TOKEN);

/** POST a moq-auth request as moq-relay 0.22 does. */
async function admission(session: SessionEvent, authorization: string | undefined = RELAY_AUTHORIZATION) {
  const body = {
    id: '00ff',
    event: 'connect',
    node: 'relay-1',
    relay: 'moq-relay/0.22.1',
    transport: 'webtransport',
    alpn: 'moq-lite-07',
    implementation: 'moq-net-rs/0.22.1',
    ...session
  };
  if (body.event === 'end') Object.assign(body, { reason: 'closed', duration: 1.5, bytes: { sent: 0, received: 0 } });
  if (body.token === undefined) delete body.token;
  const headers = new Headers({ 'content-type': 'application/json' });
  if (authorization) headers.set('authorization', authorization);
  const response = await worker.request('/relays/moq/admission', {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });
  return { status: response.status, body: response.status === 204 ? undefined : await response.json() };
}

/** The refusal kind moq-relay reads from a 403, as moq-auth parses it. */
interface Answered {
  body?: unknown;
}
const refusalOf = (result: Answered) => RefusalSchema.parse(result.body).reason;

/** A credential as a SETUP or an in-band AUTH carries it. */
const outOfBand = (token: string): SetupToken => ({ kind: 0, value: base64url.encode(token) });

describe('MoQ relay auth callout', () => {
  it("grants the token at its root, bounded by its expiry and revalidated, counted in its tenant's tier", async () => {
    const token = await moqToken();
    const result = await admission({ path: '/test/app-a/t_92/room_71', query: `jwt=${token}` });
    expect(result).toEqual({
      status: 200,
      body: {
        publish: ['camera'],
        subscribe: [],
        expires: expect.any(Number),
        revalidate: 60,
        // The tenant's stats tier, and the credential's root as the session's label.
        tier: 'test/app-a',
        label: 'test/app-a/t_92/room_71'
      }
    });
    // moq-relay refuses a grant it cannot parse, a field it does not know included.
    expect(GrantSchema.safeParse(result.body).success).toBe(true);
  });

  it('reads a type 0 SETUP token', async () => {
    const value = base64url.encode(await moqToken());
    const result = await admission({ path: '/test/app-a/t_92/room_71', token: { kind: 0, value } });
    expect(result.status).toBe(200);
  });

  it.each([
    ['beneath the root, inside a pattern', '/test/app-a/t_92/room_71/camera', ['']],
    ['above the root', '/test/app-a', ['t_92/room_71/camera']],
    ['at the root with surrounding slashes', '/test/app-a/t_92/room_71/', ['camera']]
  ])('scopes prefixes to a path %s', async (_name, path, publish) => {
    const result = await admission({ path, query: `jwt=${await moqToken()}` });
    expect(result).toMatchObject({ status: 200, body: { publish } });
  });

  it.each([
    ['beside the root', '/test/app-b/room'],
    ['beneath the root where nothing is granted', '/test/app-a/t_92/room_71/screen'],
    ['that is not canonical', '/test/app-a/t_92/../room_71'],
    ['at the requested root, outside the namespace', '/app-a/t_92/room_71'],
    ["at the same root in another consumer's namespace", '/other/app-a/t_92/room_71']
  ])('refuses a path %s', async (_name, path) => {
    const result = await admission({ path, query: `jwt=${await moqToken()}` });
    expect(result).toMatchObject({ status: 403, body: { reason: 'forbidden', error: 'access_denied' } });
  });

  it('refuses a session without a token as malformed', async () => {
    const result = await admission({ path: '/test/app-a/t_92/room_71' });
    expect(result.status).toBe(403);
    expect(refusalOf(result)).toBe('malformed');
  });

  it('refuses a SETUP token and ?jwt= that disagree as malformed', async () => {
    const [first, second] = [await moqToken(), await moqToken()];
    const result = await admission({
      path: '/test/app-a/t_92/room_71',
      query: `jwt=${second}`,
      token: outOfBand(first)
    });
    expect(refusalOf(result)).toBe('malformed');
  });

  it('refuses malformed SETUP and JWT encodings', async () => {
    // Not base64url at all: not a moq-auth request.
    expect((await admission({ path: '/', token: { kind: 0, value: '%%%' } })).status).toBe(400);
    expect(
      refusalOf(await admission({ path: '/', token: { kind: 0, value: base64url.encode(new Uint8Array([0xff])) } }))
    ).toBe('malformed');
    expect(refusalOf(await admission({ path: '/', query: 'jwt=invalid' }))).toBe('malformed');
  });

  it('refuses token types other than out-of-band as malformed', async () => {
    const token = { kind: 1, value: base64url.encode(await moqToken()) };
    expect(refusalOf(await admission({ path: '/test/app-a/t_92/room_71', token }))).toBe('malformed');
  });

  it('refuses a token the control plane did not sign', async () => {
    const { privateKey } = await generateKeyPair('ES256');
    const now = Math.floor(Date.now() / 1000);
    const forged = await new SignJWT({ root: 'app-a', publish: ['**'], subscribe: ['**'] })
      .setProtectedHeader({ alg: 'ES256', kid: MOQ_KEY_ID, typ: 'JWT' })
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .setJti('grt_forged')
      .sign(privateKey);
    const result = await admission({ path: '/app-a', query: `jwt=${forged}` });
    expect(refusalOf(result)).toBe('forbidden');
    // Nothing of an unsigned token is taken, its tenant included.
    expect(result.body).not.toHaveProperty('tier');
  });

  it('refuses an expired token on revalidation as expired, so the client renews', async () => {
    const token = await moqToken(2);
    const session = { event: 'revalidate' as const, path: '/test/app-a/t_92/room_71', query: `jwt=${token}` };
    expect((await admission(session)).status).toBe(200);
    await expect.poll(async () => (await admission(session)).status, { timeout: 5_000 }).toBe(403);
    expect(refusalOf(await admission(session))).toBe('expired');
  });

  it('closes sessions of a revoked grant at revalidation', async () => {
    const { grant_id, credentials } = await exchange();
    const session = {
      event: 'revalidate' as const,
      path: '/test/app-a/t_92/room_71',
      query: `jwt=${credentials.moq?.token}`
    };
    expect((await admission(session)).status).toBe(200);
    await database.database.update(grants).set({ revokedAt: new Date() }).where(eq(grants.id, grant_id));
    const result = await admission(session);
    expect(refusalOf(result)).toBe('forbidden');
    // Counted against the tenant the signed token is for.
    expect(RefusalSchema.parse(result.body).tier).toBe('test/app-a');
  });

  it('refuses over a quota as refused, to retry later', async () => {
    const path = '/test/app-a/t_92/room_71';
    const tokens = [await moqToken(), await moqToken()];
    await database.database.execute(
      sql`insert into quotas (namespace, organisation, max_sessions, updated_at, updated_by) values ('test', 'app-a', 1, now(), 'test')`
    );
    expect((await admission({ id: 's1', path, query: `jwt=${tokens[0]}` })).status).toBe(200);
    const result = await admission({ id: 's2', path, query: `jwt=${tokens[1]}` });
    expect(result).toMatchObject({
      status: 403,
      body: { error_description: 'the organisation is over its sessions quota', tier: 'test/app-a' }
    });
    expect(refusalOf(result)).toBe('refused');
  });

  it('counts a tenant whose names a stats tier cannot spell in the default tier, never refusing it', async () => {
    const grant = {
      ...exampleGrant(),
      requested_capabilities: { moq: { root: 'app~a', publish: [], subscribe: [''] } }
    };
    const { credentials } = GrantExchangeResultSchema.parse(await (await worker.exchange(grant)).json());
    const result = await admission({ path: '/test/app~a', query: `jwt=${credentials.moq?.token}` });
    expect(result.status).toBe(200);
    expect(result.body).not.toHaveProperty('tier');
    expect(result.body).toHaveProperty('label', 'test/app~a');
  });

  it("admits a stats token at its root, to read only the relays' stats mounted there, in the tenant's tier", async () => {
    const moq = { root: 'app-a', publish: [], subscribe: [''], stats: true };
    const grant = { ...exampleGrant(), requested_capabilities: { moq } };
    const { credentials } = GrantExchangeResultSchema.parse(await (await worker.exchange(grant)).json());
    const result = await admission({ path: '/test/app-a', query: `jwt=${credentials.moq?.token}` });
    expect(result).toEqual({
      status: 200,
      body: {
        publish: [],
        subscribe: ['.stats'],
        expires: expect.any(Number),
        revalidate: 60,
        tier: 'test/app-a',
        label: 'test/app-a'
      }
    });
    expect(GrantSchema.safeParse(result.body).success).toBe(true);
    // Beneath the stats mount it reads everything; anywhere else beneath the root, nothing.
    expect(
      (await admission({ path: '/test/app-a/.stats', query: `jwt=${credentials.moq?.token}` })).body
    ).toMatchObject({
      subscribe: ['']
    });
    const elsewhere = await admission({ path: '/test/app-a/t_92', query: `jwt=${credentials.moq?.token}` });
    expect(refusalOf(elsewhere)).toBe('forbidden');
  });

  it('accepts any username but requires the relay key as the Basic password', async () => {
    const session = { path: '/test/app-a/t_92/room_71', query: `jwt=${await moqToken()}` };
    expect((await admission(session, basic(MOQ_RELAY_TOKEN, 'relay-2'))).status).toBe(200);
    for (const authorization of [
      '',
      basic('wrong'),
      basic(''),
      `Bearer ${MOQ_RELAY_TOKEN}`,
      `Basic ${btoa(MOQ_RELAY_TOKEN)}`,
      'Basic %%%'
    ])
      expect((await admission(session, authorization)).status).toBe(401);
    await worker.restart({ MOQ_RELAY_TOKEN: '' });
    expect((await admission(session, basic(''))).status).toBe(401);
  });

  it('acknowledges the end of a session', async () => {
    expect(await admission({ event: 'end', path: '/test/app-a/t_92/room_71' })).toEqual({
      status: 204,
      body: undefined
    });
  });

  it('rejects requests that are not moq-auth requests', async () => {
    const response = await worker.request('/relays/moq/admission', {
      method: 'POST',
      headers: { authorization: RELAY_AUTHORIZATION },
      body: '{"event":"connect"}'
    });
    expect(response.status).toBe(400);
  });
});

describe("Gatekeeper's own stats reads", () => {
  /** The token gatekeeper signs for itself to read stats with (src/relays/traffic.ts). */
  async function readerToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ root: '.stats', publish: [], subscribe: ['**'] })
      .setProtectedHeader({ alg: 'ES256', kid: MOQ_KEY_ID, typ: 'JWT' })
      .setIssuedAt(now)
      .setExpirationTime(now + 60)
      .setJti('gatekeeper-stats-reader')
      .sign(MOQ_SIGNING_KEY);
  }

  it.each([
    ['a node', '/.stats/node/relay-1', '.stats/node/relay-1'],
    [
      "a root's view of a node",
      '/.stats/root/test\\/app-a\\/t_92/node/relay-1',
      '.stats/root/test\\/app-a\\/t_92/node/relay-1'
    ]
  ])("roots the grant at %s's stats broadcast, which /fetch reads", async (_name, path, root) => {
    const result = await admission({ path, query: `jwt=${await readerToken()}`, transport: 'http' });
    expect(result).toEqual({
      status: 200,
      body: { root, publish: [], subscribe: [''], expires: expect.any(Number), revalidate: 60 }
    });
    // The read's end is acknowledged, and leaves no more trace in the ledger than its connect did.
    expect((await admission({ event: 'end', path, transport: 'http' })).status).toBe(204);
    expect(await database.database.select().from(relayNodes)).toEqual([]);
    // Any other session's end says the relay was heard from, whatever its transport.
    expect((await admission({ event: 'end', path: '/test/app-a', transport: 'http' })).status).toBe(204);
    expect(await database.database.select().from(relayNodes)).toHaveLength(1);
  });

  it.each([
    ['all stats', '/.stats'],
    ['a node beneath another path', '/.stats/node/relay-1/more'],
    ['a path outside the stats', '/test/app-a'],
    ['a root view without a node', '/.stats/root/test\\/app-a']
  ])('refuses %s', async (_name, path) => {
    const result = await admission({ path, query: `jwt=${await readerToken()}`, transport: 'http' });
    expect(result).toMatchObject({ status: 403, body: { reason: 'forbidden' } });
  });

  it('reads over HTTP only', async () => {
    const result = await admission({ path: '/.stats/node/relay-1', query: `jwt=${await readerToken()}` });
    expect(result.status).toBe(403);
  });
});

describe('credentials attached in band', () => {
  const path = '/test/app-a/t_92/room_71';

  /** A session connected with a fresh grant's token (`?jwt=`), and a second grant of the same subject to renew it with. */
  async function connected(id = 's1') {
    const first = await exchange();
    const renewal = await exchange();
    const query = `jwt=${first.credentials.moq?.token}`;
    expect((await admission({ id, path, query })).status).toBe(200);
    const token = outOfBand(renewal.credentials.moq?.token ?? '');
    // What the relay reports of the session: `query` keeps the first token as dialed, `token` carries the renewal.
    const request = { id, path, query, token };
    return { id, query, first, renewal, request };
  }

  const credentialRows = () => database.database.select().from(moqSessionCredentials);
  const sessionRow = async (id: string) =>
    (await database.database.select().from(moqSessions).where(eq(moqSessions.id, id)))[0];

  it("admits a renewal from its token while ?jwt= still holds the session's first, and keeps it apart", async () => {
    const session = await connected();
    const before = await sessionRow(session.id);
    const result = await admission({ ...session.request, event: 'attach', auth: 'a1' });
    expect(result).toEqual({
      status: 200,
      body: {
        publish: ['camera'],
        subscribe: [],
        expires: expect.any(Number),
        revalidate: 60,
        // The same tier as the session it joins, which the relay never moves a running session from.
        tier: 'test/app-a',
        label: 'test/app-a/t_92/room_71'
      }
    });
    expect(GrantSchema.safeParse(result.body).success).toBe(true);
    expect(await credentialRows()).toEqual([
      expect.objectContaining({
        node: 'relay-1',
        sessionId: session.id,
        auth: 'a1',
        grantId: session.renewal.grant_id,
        endedAt: null
      })
    ]);
    // It joins the session: no weight added, and its own reservation released.
    expect((await sessionRow(session.id))?.weightKbps).toBe(before?.weightKbps);
    const [renewal] = await database.database.select().from(grants).where(eq(grants.id, session.renewal.grant_id));
    expect(renewal?.moqReservedUntil).toBeNull();
  });

  it("joins the attached grant to the session's chain, with every grant already on the attached one's", async () => {
    const session = await connected();
    // A grant earlier attached elsewhere continued the renewal's own chain; it moves with it.
    const earlier = await exchange();
    await database.database
      .update(grants)
      .set({ lineage: session.renewal.grant_id })
      .where(eq(grants.id, earlier.grant_id));
    expect((await admission({ ...session.request, event: 'attach', auth: 'a1' })).status).toBe(200);
    const lineages = await database.database.select({ id: grants.id, lineage: grants.lineage }).from(grants);
    expect(new Map(lineages.map(row => [row.id, row.lineage]))).toEqual(
      new Map([
        [session.first.grant_id, session.first.grant_id],
        [session.renewal.grant_id, session.first.grant_id],
        [earlier.grant_id, session.first.grant_id]
      ])
    );
    // A second attach of the same chain changes nothing.
    expect((await admission({ ...session.request, event: 'attach', auth: 'a1' })).status).toBe(200);
  });

  it('revalidates and ends an attached credential apart from its session', async () => {
    const session = await connected();
    expect((await admission({ ...session.request, event: 'attach', auth: 'a1' })).status).toBe(200);
    expect((await admission({ ...session.request, event: 'revalidate', auth: 'a1' })).status).toBe(200);
    expect((await admission({ id: session.id, path, query: session.query, event: 'revalidate' })).status).toBe(200);
    expect(await admission({ ...session.request, event: 'end', auth: 'a1' })).toEqual({ status: 204, body: undefined });
    expect(await credentialRows()).toEqual([
      expect.objectContaining({ auth: 'a1', endReason: 'closed', endedAt: expect.any(Date) })
    ]);
    expect((await sessionRow(session.id))?.endedAt).toBeNull();
    // A repeated end changes nothing.
    expect((await admission({ ...session.request, event: 'end', auth: 'a1' })).status).toBe(204);
  });

  it("refuses an attached credential's revalidation once its grant is revoked, without touching the session's own", async () => {
    const session = await connected();
    expect((await admission({ ...session.request, event: 'attach', auth: 'a1' })).status).toBe(200);
    await database.database
      .update(grants)
      .set({ revokedAt: new Date() })
      .where(eq(grants.id, session.renewal.grant_id));
    expect(refusalOf(await admission({ ...session.request, event: 'revalidate', auth: 'a1' }))).toBe('forbidden');
    expect((await admission({ id: session.id, path, query: session.query, event: 'revalidate' })).status).toBe(200);
  });

  it("ends every attached credential with the session's own end", async () => {
    const session = await connected();
    expect((await admission({ ...session.request, event: 'attach', auth: 'a1' })).status).toBe(200);
    expect((await admission({ id: session.id, path, query: session.query, event: 'end' })).status).toBe(204);
    expect(await credentialRows()).toEqual([
      expect.objectContaining({ endReason: 'closed', endedAt: expect.any(Date) })
    ]);
  });

  it('refuses an attached credential without its out-of-band token as malformed', async () => {
    const session = await connected();
    const result = await admission({ id: session.id, path, query: session.query, event: 'attach', auth: 'a1' });
    expect(refusalOf(result)).toBe('malformed');
    expect(await credentialRows()).toEqual([]);
  });

  it('refuses a credential attaching to a session that is not running', async () => {
    const session = await connected();
    const result = await admission({ ...session.request, id: 'unknown', event: 'attach', auth: 'a1' });
    expect(refusalOf(result)).toBe('refused');
  });

  it("refuses another subject's credential grafted onto a session as forbidden", async () => {
    const session = await connected();
    const stranger = await exchange(300, 'app-a:user:someone-else');
    const token = outOfBand(stranger.credentials.moq?.token ?? '');
    const result = await admission({ ...session.request, token, event: 'attach', auth: 'a1' });
    expect(result).toMatchObject({
      status: 403,
      body: { error_description: "the credential is not the session's to renew" }
    });
    expect(refusalOf(result)).toBe('forbidden');
  });

  it("admits another subject's credential in the session's own chain of grants", async () => {
    const session = await connected();
    const renewal = await exchange(300, 'app-a:user:someone-else');
    await database.database
      .update(grants)
      .set({ lineage: session.first.grant_id })
      .where(eq(grants.id, renewal.grant_id));
    const token = outOfBand(renewal.credentials.moq?.token ?? '');
    expect((await admission({ ...session.request, token, event: 'attach', auth: 'a1' })).status).toBe(200);
  });

  it("refuses a credential for another tenant than the session's as forbidden", async () => {
    const session = await connected();
    const response = await worker.exchange({
      ...exampleGrant(),
      requested_capabilities: { moq: { root: 'app-b', publish: [''], subscribe: [] } }
    });
    const other = GrantExchangeResultSchema.parse(await response.json());
    const token = outOfBand(other.credentials.moq?.token ?? '');
    expect(refusalOf(await admission({ ...session.request, token, event: 'attach', auth: 'a1' }))).toBe('forbidden');
  });

  it('counts an attachment against quotas as its session, never twice', async () => {
    const session = await connected();
    await database.database.execute(
      sql`insert into quotas (namespace, organisation, max_sessions, updated_at, updated_by) values ('test', 'app-a', 1, now(), 'test')`
    );
    expect((await admission({ ...session.request, event: 'attach', auth: 'a1' })).status).toBe(200);
    expect((await admission({ ...session.request, event: 'revalidate', auth: 'a1' })).status).toBe(200);
  });

  it("checks an attached credential against quotas as its session's kind, at its attach and revalidations", async () => {
    const session = await connected();
    // A monitor session, admitted over the monthly-bytes quota, renewed with a grant from before the ledger had kinds.
    await database.database.update(moqSessions).set({ kind: 'monitor' }).where(eq(moqSessions.id, session.id));
    await database.database.update(grants).set({ moqKind: null }).where(eq(grants.id, session.renewal.grant_id));
    await database.database.execute(
      sql`insert into quotas (namespace, organisation, max_monthly_bytes, updated_at, updated_by) values ('test', 'app-a', 0, now(), 'test')`
    );
    expect((await admission({ ...session.request, event: 'attach', auth: 'a1' })).status).toBe(200);
    expect((await admission({ ...session.request, event: 'revalidate', auth: 'a1' })).status).toBe(200);
  });

  it('keeps a session that went quiet its own until its relay ends it: back, it revalidates and renews in band', async () => {
    const session = await connected();
    expect((await admission({ ...session.request, event: 'attach', auth: 'a1' })).status).toBe(200);
    const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await database.database
      .update(moqSessions)
      .set({ lastSeenAt: longAgo })
      .where(and(eq(moqSessions.node, 'relay-1'), eq(moqSessions.id, session.id)));
    await worker.scheduled();
    expect(await sessionRow(session.id)).toMatchObject({ endedAt: null, endReason: null });
    expect((await admission({ id: session.id, path, query: session.query, event: 'revalidate' })).status).toBe(200);
    expect((await admission({ ...session.request, event: 'attach', auth: 'a2' })).status).toBe(200);
    expect(await credentialRows()).toEqual(
      expect.arrayContaining([expect.objectContaining({ auth: 'a2', endedAt: null })])
    );
  });
});
