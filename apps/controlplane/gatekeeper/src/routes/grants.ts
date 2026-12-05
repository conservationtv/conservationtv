import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { GatekeeperError } from '../errors.ts';
import { exchangeGrant } from '../grants/exchange.ts';
import { GrantSchema, type GrantV1, GrantV1Schema } from '../grants/grant.ts';
import type { GrantExchangeResult, IrohCredential, MoqCredential } from '../grants/issue.ts';
import { requireConsumer } from '../middleware/consumer.ts';
import {
  busy,
  forbidden,
  invalidRequest,
  operationVersion,
  quotaExceeded,
  strictJsonBody,
  unauthorized,
  unavailable,
  validator,
  versionMismatch
} from './openapi.ts';

/** Version 1's MoQ credential, which named only its relay's URL. */
type MoqCredentialV1 = Omit<MoqCredential, 'node' | 'fallbacks'>;

/** Version 1's credentials. */
interface CredentialsV1 {
  moq?: MoqCredentialV1;
  iroh?: IrohCredential;
}

/** Version 1's result: its credentials named only their relay's URL. */
function v1Result(result: GrantExchangeResult) {
  const { moq, iroh } = result.credentials;
  const credentials: CredentialsV1 = {};
  if (moq) credentials.moq = { relay: moq.relay, root: moq.root, token: moq.token, expires_at: moq.expires_at };
  if (iroh) credentials.iroh = iroh;
  return { ...result, credentials };
}

/** Exchange at version 1, which has no refusal for a busy cluster: it is the relays being unavailable to it. */
async function exchangeV1(grant: GrantV1): Promise<GrantExchangeResult> {
  try {
    return await exchangeGrant(grant, { enforceQuotas: false });
  } catch (error) {
    if (error instanceof GatekeeperError && error.code === 'relay_busy') {
      throw new GatekeeperError('relay_unavailable', { cause: error });
    }
    throw error;
  }
}

// Versions belong to individual operations. Keep their declarations together.
export default new Hono()
  .post(
    '/exchange',
    describeRoute({
      operationId: 'grants.exchange',
      ...operationVersion(1),
      summary: 'Exchange a grant',
      description:
        'Exchanges a grant for relay credentials: a MoQ capability token and/or an Iroh endpoint lease. Requires the ' +
        "environment's consumer token as `Authorization: Bearer …`. Responses are secrets and are never cacheable.",
      responses: {
        200: { description: 'The issued relay credentials' },
        400: invalidRequest,
        401: unauthorized,
        403: forbidden,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requireConsumer,
    strictJsonBody,
    validator('json', GrantV1Schema),
    async c => {
      const result = await exchangeV1(c.req.valid('json'));
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');
      return c.json(v1Result(result), 200);
    }
  )
  .post(
    '/exchange',
    describeRoute({
      operationId: 'grants.exchange',
      ...operationVersion(2),
      summary: 'Exchange a grant',
      description:
        'Exchanges a grant for relay credentials: a MoQ capability token and/or an Iroh endpoint lease. Requires the ' +
        "environment's consumer token as `Authorization: Bearer …`. Responses are secrets and are never cacheable. " +
        'From this version, the MoQ credential is placed on the nearest relay to `location` with room for what its ' +
        "sessions carry (`moq.kind`), and names that relay's `node`, and as `fallbacks` the other relays, in the order " +
        'to try them when that one cannot be reached: each admits the token. `quota_exceeded` (403) when the organisation ' +
        "(the root's first segment) is over its concurrent-session or monthly byte quota, and `relay_busy` (503, with " +
        '`Retry-After`) when every relay is at its hard budget.',
      responses: {
        200: { description: 'The issued relay credentials' },
        400: invalidRequest,
        401: unauthorized,
        403: quotaExceeded,
        412: versionMismatch,
        503: busy
      }
    }),
    requireConsumer,
    strictJsonBody,
    validator('json', GrantSchema),
    async c => {
      const result = await exchangeGrant(c.req.valid('json'), { enforceQuotas: true });
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');
      return c.json(result, 200);
    }
  );
