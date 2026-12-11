import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { grants } from '../src/db/schema.ts';
import { connectTestDatabase, CONSUMER_TOKEN, startWorker } from './support/harness.ts';
import { exchanged, moqGrant, relay, sessionId } from './support/relay.ts';

// A stand-in for the Access team's certificate endpoint, with a signing key of its own: gatekeeper verifies Access
// JWTs against whatever the team domain publishes, exactly as it does deployed.
const AUDIENCE = 'test-admin-application-aud';
const accessKeys = await generateKeyPair('RS256', { extractable: true });
const strangerKeys = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...(await exportJWK(accessKeys.publicKey)), kid: 'access-1', alg: 'RS256', use: 'sig' };
const certs: Server = createServer((request, response) => {
  if (request.url !== '/cdn-cgi/access/certs') return void response.writeHead(404).end();
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [jwk] }));
});
await new Promise<void>(resolve => certs.listen(0, '127.0.0.1', resolve));
// SAFETY: a server listening on a TCP port reports its address as an AddressInfo.
const TEAM = `http://127.0.0.1:${(certs.address() as AddressInfo).port}`;
const ACCESS = { ADMIN_DEV_IDENTITY: '', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUDIENCE };

const databaseUrl = inject('databaseUrl');
const database = connectTestDatabase(databaseUrl);
const worker = await startWorker({ connectionString: databaseUrl });
const relays = relay(worker);

beforeEach(async () => {
  await worker.restart({});
  await database.reset();
});

afterAll(async () => {
  await worker.close();
  await database.close();
  await new Promise(resolve => certs.close(resolve));
});

interface Claims {
  email?: string;
  common_name?: string;
}

/** What a test changes of the Access JWT it signs. */
interface Forgery {
  audience?: string;
  issuer?: string;
  key?: typeof accessKeys.privateKey;
  expires?: string;
}

/** An Access JWT, as Access would issue it, unless the test says otherwise. */
function accessJwt(claims: Claims, options: Forgery = {}) {
  return new SignJWT({ ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'access-1' })
    .setIssuer(options.issuer ?? TEAM)
    .setAudience(options.audience ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(options.expires ?? '5m')
    .sign(options.key ?? accessKeys.privateKey);
}

/** A request to the admin API, with the Access JWT to present. */
interface AdminRequest extends RequestInit {
  jwt?: string;
}

async function admin(path: string, init: AdminRequest = {}) {
  // The JWT, when given, is presented as Access presents it; a JSON body is labelled as one.
  const headers = new Headers(init.headers);
  if (init.jwt !== undefined) headers.set('cf-access-jwt-assertion', init.jwt);
  if (init.body !== undefined) headers.set('content-type', 'application/json');
  const response = await worker.request(`/admin/api${path}`, { ...init, headers });
  const text = await response.text();
  const body: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: response.status, body };
}

/** A body an admin operation takes. */
type AdminInput = Record<string, string | number | boolean | null>;

const json = (method: string, body: AdminInput): RequestInit => ({ method, body: JSON.stringify(body) });

describe('admin authentication', () => {
  it('acts as the development administrator locally, without Access', async () => {
    expect(await admin('/identity')).toEqual({
      status: 200,
      body: { identity: 'developer@localhost', kind: 'development' }
    });
  });

  it('refuses everything when neither Access nor a development administrator is configured', async () => {
    await worker.restart({ ADMIN_DEV_IDENTITY: '' });
    expect(await admin('/identity')).toMatchObject({ status: 401, body: { error: 'access_denied' } });
  });

  it('admits a person or a service token by a verified Access JWT, from its header or cookie', async () => {
    await worker.restart(ACCESS);
    const person = await accessJwt({ email: 'ops@example.com' });
    expect(await admin('/identity', { jwt: person })).toEqual({
      status: 200,
      body: { identity: 'ops@example.com', kind: 'user' }
    });
    const cookie = await admin('/identity', { headers: { cookie: `other=1; CF_Authorization=${person}` } });
    expect(cookie.body).toEqual({ identity: 'ops@example.com', kind: 'user' });
    const service = await accessJwt({ common_name: 'pulumi.access' });
    expect((await admin('/identity', { jwt: service })).body).toEqual({ identity: 'pulumi.access', kind: 'service' });
  });

  it.each([
    ['no JWT', undefined],
    ['another audience', () => accessJwt({ email: 'ops@example.com' }, { audience: 'other' })],
    ['another issuer', () => accessJwt({ email: 'ops@example.com' }, { issuer: 'https://other.cloudflareaccess.com' })],
    ['an expired JWT', () => accessJwt({ email: 'ops@example.com' }, { expires: '-1m' })],
    ['a key Access did not publish', () => accessJwt({ email: 'ops@example.com' }, { key: strangerKeys.privateKey })],
    ['no identity', () => accessJwt({})]
  ])('refuses %s', async (_label, make) => {
    await worker.restart(ACCESS);
    const result = await admin('/consumers', { jwt: make === undefined ? undefined : await make() });
    expect(result).toMatchObject({ status: 401, body: { error: 'access_denied' } });
  });
});

describe('consumers', () => {
  const token = 'a'.repeat(64);

  it('creates a consumer whose token then exchanges grants, and keeps only its digest', async () => {
    const created = await admin('/consumers/staging', json('PUT', { token }));
    expect(created).toMatchObject({
      status: 200,
      body: { changed: true, consumer: { namespace: 'staging', suspended_at: null } }
    });
    expect((await worker.exchange(moqGrant('org-a'), token)).status).toBe(200);
    const listed = await admin('/consumers');
    expect(listed.body).toEqual({
      consumers: ['other', 'staging', 'test'].map(namespace => expect.objectContaining({ namespace }))
    });
    expect(JSON.stringify(listed.body)).not.toContain(token);
  });

  it('changes nothing for the token it already has, and replaces a new one at once', async () => {
    await admin('/consumers/staging', json('PUT', { token }));
    expect((await admin('/consumers/staging', json('PUT', { token }))).body).toMatchObject({ changed: false });
    const next = 'b'.repeat(64);
    expect((await admin('/consumers/staging', json('PUT', { token: next }))).body).toMatchObject({ changed: true });
    expect((await worker.exchange(moqGrant('org-a'), token)).status).toBe(401);
    expect((await worker.exchange(moqGrant('org-a'), next)).status).toBe(200);
  });

  it("refuses another consumer's token, and tokens too short to be secret", async () => {
    expect(await admin('/consumers/staging', json('PUT', { token: CONSUMER_TOKEN.padEnd(32, 'x') }))).toMatchObject({
      status: 200
    });
    expect(await admin('/consumers/third', json('PUT', { token: CONSUMER_TOKEN.padEnd(32, 'x') }))).toMatchObject({
      status: 409,
      body: { error: 'conflict' }
    });
    expect((await admin('/consumers/third', json('PUT', { token: 'short' }))).status).toBe(400);
  });

  it('suspends, resumes and removes a consumer', async () => {
    expect((await admin('/consumers/test', json('PATCH', { suspended: true }))).body).toMatchObject({
      suspended_at: expect.any(String)
    });
    expect((await worker.exchange(moqGrant('org-a'))).status).toBe(401);
    expect((await admin('/consumers/test', json('PATCH', { suspended: false }))).body).toMatchObject({
      suspended_at: null
    });
    expect((await worker.exchange(moqGrant('org-a'))).status).toBe(200);
    expect((await admin('/consumers/test', { method: 'DELETE' })).status).toBe(200);
    expect((await worker.exchange(moqGrant('org-a'))).status).toBe(401);
    expect((await admin('/consumers/test', { method: 'DELETE' })).status).toBe(404);
  });
});

describe('grants', () => {
  async function liveSession(path: string, subject = 'app:test') {
    const { body } = await exchanged(await worker.exchange({ ...moqGrant(path, { publish: true }), subject }));
    const moq = body.credentials!.moq!;
    const session = { node: moq.node, id: sessionId(), path: `/${moq.root}`, token: moq.token };
    expect(await relays.connect(session)).toBe(200);
    return { grantId: body.grant_id, session };
  }

  it('lists grants and revokes one, closing its sessions at their next revalidation', async () => {
    const { grantId, session } = await liveSession('org-a/camera');
    const listed = await admin('/grants?namespace=test');
    expect(listed.body).toHaveProperty('grants', [
      expect.objectContaining({
        id: grantId,
        organisation: 'org-a',
        moq: expect.objectContaining({ root: 'test/org-a/camera', kind: 'publisher', node: 'local' }),
        revoked_at: null
      })
    ]);
    expect(await admin(`/grants/${grantId}/revoke`, { method: 'POST' })).toEqual({ status: 200, body: { revoked: 1 } });
    expect(await relays.revalidate(session)).toBe(403);
    expect((await admin(`/grants/${grantId}/revoke`, { method: 'POST' })).status).toBe(404);
    const revoked = await admin('/grants?status=revoked');
    expect(revoked.body).toHaveProperty('grants', [
      expect.objectContaining({ id: grantId, revoked_by: 'developer@localhost' })
    ]);
    expect((await admin('/grants')).body).toHaveProperty('grants', []);
  });

  it('revokes the whole chain of renewals a grant belongs to', async () => {
    const first = await liveSession('org-a/camera');
    const renewal = await liveSession('org-a/camera');
    const unrelated = await liveSession('org-a/camera');
    // A renewal continues its first grant's chain.
    await database.database.update(grants).set({ lineage: first.grantId }).where(eq(grants.id, renewal.grantId));
    expect(await admin(`/grants/${renewal.grantId}/revoke`, { method: 'POST' })).toEqual({
      status: 200,
      body: { revoked: 2 }
    });
    expect(await relays.revalidate(first.session)).toBe(403);
    expect(await relays.revalidate(renewal.session)).toBe(403);
    expect(await relays.revalidate(unrelated.session)).toBe(200);
  });

  it.each([
    ['its first grant', 'first'],
    ['the renewal attached to it', 'renewal']
  ] as const)('revokes a renewal attached in band with the session it joined, from %s', async (_name, which) => {
    const first = await liveSession('org-a/camera');
    const { body } = await exchanged(
      await worker.exchange({ ...moqGrant('org-a/camera', { publish: true }), subject: 'app:test' })
    );
    const renewal = { grantId: body.grant_id, token: body.credentials!.moq!.token };
    expect(await relays.attach(first.session, renewal.token, 'a1')).toBe(200);
    const unrelated = await liveSession('org-a/other');
    const target = which === 'first' ? first.grantId : renewal.grantId;
    expect(await admin(`/grants/${target}/revoke`, { method: 'POST' })).toEqual({ status: 200, body: { revoked: 2 } });
    expect(await relays.revalidate(first.session)).toBe(403);
    expect(await relays.attach(first.session, renewal.token, 'a1', 'revalidate')).toBe(403);
    expect(await relays.revalidate(unrelated.session)).toBe(200);
  });

  it('revokes every grant of a subject or an organisation in a namespace', async () => {
    await liveSession('org-a/one', 'app:alice');
    await liveSession('org-a/two', 'app:alice');
    await liveSession('org-b/one', 'app:bob');
    await liveSession('org-c/one', 'app:carol');
    const bySubject = await admin('/grants/revoke', json('POST', { namespace: 'test', subject: 'app:alice' }));
    expect(bySubject.body).toEqual({ revoked: 2 });
    const byOrganisation = await admin('/grants/revoke', json('POST', { namespace: 'test', organisation: 'org-b' }));
    expect(byOrganisation.body).toEqual({ revoked: 1 });
    expect((await admin('/grants/revoke', json('POST', { namespace: 'test' }))).status).toBe(400);
    expect((await admin('/grants')).body).toHaveProperty('grants', [expect.objectContaining({ subject: 'app:carol' })]);
  });
});

describe('sessions, usage, quotas and relays', () => {
  it("reads and sets any namespace's records", async () => {
    const { body } = await exchanged(await worker.exchange(moqGrant('org-a/camera', { publish: true })));
    const moq = body.credentials!.moq!;
    const session = { node: moq.node, id: sessionId(), path: `/${moq.root}`, token: moq.token };
    await relays.connect(session);
    expect((await admin('/sessions?namespace=test')).body).toMatchObject({ sessions: [expect.anything()] });
    expect((await admin('/sessions?namespace=other')).body).toHaveProperty('sessions', []);
    await relays.end(session, { sent: 10, received: 20, duration: 120 });
    expect((await admin('/usage')).body).toHaveProperty('organisations', [
      {
        namespace: 'test',
        organisation: 'org-a',
        bytes_sent: 10,
        bytes_received: 20,
        // Nothing metered: no relay's stats were read.
        metered_bytes_sent: 0,
        metered_bytes_received: 0,
        minutes: 2,
        sessions: 1
      }
    ]);
    const set = await admin('/quotas/other/org-x', json('PUT', { max_sessions: 3, max_monthly_bytes: null }));
    expect(set.body).toMatchObject({
      namespace: 'other',
      organisation: 'org-x',
      max_sessions: 3,
      updated_by: 'developer@localhost'
    });
    expect((await admin('/quotas')).body).toMatchObject({ quotas: [expect.anything()] });
    expect((await admin('/quotas/other/org-x', { method: 'DELETE' })).status).toBe(200);
    expect((await admin('/quotas/other/org-x', { method: 'DELETE' })).status).toBe(404);
    expect((await admin('/relays')).body).toHaveProperty('relays', [
      expect.objectContaining({
        node: 'local',
        capacity_kbps: 100_000,
        soft_budget_kbps: 70_000,
        hard_budget_kbps: 90_000,
        state: 'ok',
        limited_by: null,
        machine: null
      })
    ]);
    // Local development has one Iroh relay, named by its URL alone: none to list, and nothing leased.
    expect((await admin('/iroh')).body).toMatchObject({ url: 'http://localhost:3340/', leases: 0, relays: [] });
  });

  it('answers 404 for an unknown admin operation', async () => {
    expect((await admin('/nothing')).status).toBe(404);
  });
});

describe('the admin UI', () => {
  it('is served beneath /admin/, its page for any of its routes', async () => {
    const redirect = await worker.request('/admin');
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get('location')).toBe('/admin/');
    for (const path of ['/admin/', '/admin/relays', '/admin/consumers/test']) {
      const page = await worker.request(path);
      expect(page.status).toBe(200);
      expect(page.headers.get('content-type')).toMatch(/^text\/html/);
      expect(await page.text()).toMatch(/<!doctype html>/i);
    }
  });

  it('is refused without Access', async () => {
    await worker.restart(ACCESS);
    expect((await worker.request('/admin/')).status).toBe(401);
    const page = await worker.request('/admin/', {
      headers: { 'cf-access-jwt-assertion': await accessJwt({ email: 'ops@example.com' }) }
    });
    expect(page.status).toBe(200);
  });
});
