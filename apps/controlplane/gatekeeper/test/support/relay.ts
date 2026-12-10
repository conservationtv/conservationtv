import { base64url, SignJWT } from 'jose';
import { MOQ_KEY_ID, MOQ_RELAY_TOKEN, MOQ_SIGNING_KEY, type TestWorker } from './harness.ts';

/** The Authorization header moq-relay derives from `https://moq-relay:<key>@…` userinfo. */
export const RELAY_AUTHORIZATION = `Basic ${btoa(`moq-relay:${MOQ_RELAY_TOKEN}`)}`;

/** A session as a test relay reports it. */
export interface Session {
  node: string;
  id: string;
  /** The dialed path, with its leading slash. */
  path: string;
  token: string;
  transport?: string;
}

/** What an ended session moved, and for how long, in seconds. */
export interface Ended {
  sent: number;
  received: number;
  duration: number;
}

/** Byte totals an `end` reports. */
interface Bytes {
  sent: number;
  received: number;
}

/** A credential as an in-band AUTH carries it: out of band (type 0), base64url. */
interface OutOfBandToken {
  kind: 0;
  value: string;
}

/** A moq-auth request, as moq-relay 0.22 posts it for a session, or for a credential attached to one in band (`auth`). */
interface Callout {
  id: string;
  node: string;
  event: 'connect' | 'attach' | 'revalidate' | 'end';
  transport: string;
  path: string;
  query: string;
  /** An attached credential's out-of-band token, while `query` keeps the session's first. */
  token?: OutOfBandToken;
  /** The relay's ID for an attached credential. */
  auth?: string;
  reason?: string;
  duration?: number;
  bytes?: Bytes;
}

/**
 * A relay's view of its sessions, driving gatekeeper's moq-auth callout as moq-relay 0.22 does: `connect`, then
 * `revalidate` on its cadence, then `end` with what the session moved.
 */
export function relay(worker: TestWorker) {
  const post = async (body: Callout) => {
    const response = await worker.request('/relays/moq/admission', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: RELAY_AUTHORIZATION },
      body: JSON.stringify(body)
    });
    return response.status;
  };
  const request = (session: Session, event: Callout['event']): Callout => ({
    id: session.id,
    node: session.node,
    event,
    transport: session.transport ?? 'quic',
    path: session.path,
    query: `jwt=${session.token}`
  });
  return {
    connect: (session: Session) => post(request(session, 'connect')),
    revalidate: (session: Session) => post(request(session, 'revalidate')),
    /** Present `token` in band on the running `session` as attachment `auth`: its `attach`, or a later `revalidate`. */
    attach: (session: Session, token: string, auth: string, event: 'attach' | 'revalidate' = 'attach') =>
      post({ ...request(session, event), token: { kind: 0, value: base64url.encode(token) }, auth }),
    end: (session: Session, ended: Ended = { sent: 0, received: 0, duration: 1 }) =>
      post({
        ...request(session, 'end'),
        reason: 'closed',
        duration: ended.duration,
        bytes: { sent: ended.sent, received: ended.received }
      })
  };
}

/** A position, in degrees. A type rather than an interface, so a grant carrying it is JSON. */
export type Location = {
  latitude: number;
  longitude: number;
};

/** What a test asks of a MoQ capability. */
export interface GrantOptions {
  publish?: boolean;
  kind?: 'publisher' | 'viewer' | 'monitor';
  location?: Location;
}

/** A MoQ capability as a test asks for it. */
export type MoqCapability = {
  root: string;
  publish: string[];
  subscribe: string[];
  kind?: GrantOptions['kind'];
};

/** The capabilities a test grant asks for. */
export type Capabilities = {
  moq: MoqCapability;
};

/** A grant for `grants.exchange` v2. */
export type MoqGrant = {
  subject: string;
  requested_capabilities: Capabilities;
  expires_in: number;
  location?: Location;
};

/** A MoQ capability to exchange at `grants.exchange` v2, for an organisation's path in the test namespace. */
export function moqGrant(path: string, options: GrantOptions = {}): MoqGrant {
  const grant: MoqGrant = {
    subject: 'app:test',
    requested_capabilities: { moq: { root: path, publish: options.publish ? [''] : [], subscribe: [''] } },
    expires_in: 300
  };
  if (options.kind !== undefined) grant.requested_capabilities.moq.kind = options.kind;
  if (options.location !== undefined) grant.location = options.location;
  return grant;
}

/** A MoQ credential as an exchange answers it. */
export interface MoqCredential {
  relay: string;
  node: string;
  fallbacks?: Fallback[];
  root: string;
  token: string;
}

/** A relay a credential names to fall back to. */
export interface Fallback {
  relay: string;
  node: string;
}

/** The credentials an exchange issued. */
export interface Credentials {
  moq?: MoqCredential;
}

/** What an exchange answered: a grant's ID and credentials, or an error. */
export interface ExchangeBody {
  error?: string;
  grant_id: string;
  credentials?: Credentials;
}

/** A response's JSON body, as the test's assertions read it. */
export async function readJson<Body>(response: Response): Promise<Body> {
  // SAFETY: test bodies are asserted on field by field; a wrong shape fails those assertions.
  return (await response.json()) as Body;
}

/** What a v2 exchange answered: its status, `Retry-After` and body. */
export async function exchanged(response: Response) {
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    body: await readJson<ExchangeBody>(response)
  };
}

let sessionCounter = 0;
/** A fresh relay session ID. */
export const sessionId = () => `s${(sessionCounter += 1).toString(16).padStart(4, '0')}`;

/** Claims a test adds to a peer token, or replaces in it. */
export type ExtraClaims = Record<string, string | string[]>;

/** What a test peer token says, beside who dials whom: how long it lasts, or claims to add or replace. */
export interface PeerTokenOptions {
  expiresIn?: number;
  claims?: ExtraClaims;
}

/** A peer token for `from` dialing `to`, signed as gatekeeper signs one (src/moq/peer-tokens.ts). */
export async function signedPeerToken(from: string, to: string, options: PeerTokenOptions = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ use: 'peer', from, to, ...options.claims })
    .setProtectedHeader({ alg: 'ES256', kid: MOQ_KEY_ID, typ: 'JWT' })
    .setIssuedAt(now)
    .setExpirationTime(now + (options.expiresIn ?? 3600))
    .setJti(`lnk_test_${from}_${to}`)
    .sign(MOQ_SIGNING_KEY);
}
