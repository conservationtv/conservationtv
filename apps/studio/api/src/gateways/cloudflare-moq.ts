import { relayMetrics } from '@conservationtv/reports';
import { decodeJwt } from 'jose';
import { z } from 'zod';
import { useEnvironment } from '../env/env.ts';
import { ApiFailure } from '../errors.ts';
import { selectGatewayCredentials } from '../services/gateways.ts';
import { CONNECTION_LIFETIME_SECONDS, HANG_BROADCAST, provider } from './provider.ts';
import { reportedDeliveries } from './reported.ts';

// A Cloudflare MoQ relay (https://developers.cloudflare.com/moq/): a relay of the organisation's own, made in its
// Cloudflare account, which every Cloudflare location serves. It is published to and read by MoQ, as conservation.tv
// is, and holds every delivery made to it, each as its own broadcast.
//
// What admits a connection is one of the relay's connection tokens, which Cloudflare issues and this API only copies:
// one that publishes and subscribes, and one that only subscribes. A token covers the whole relay and lasts up to a
// year, so there is no credential per caller or per delivery: every publisher is given the first and every reader the
// second, and whoever holds one reads everything on the relay until it expires or is revoked in Cloudflare. They are
// the gateway's credentials, never its settings, and nothing else is registered: a token names its relay.
//
// The relay reads its token as the path of the URL dialled, not as a query parameter (`tokenIn`), at the endpoint for
// the draft of MoQ Transport it is spoken by. Publishers and readers must use the same one.
//
// Cloudflare says nothing of what is on a relay, by an API or by stats. What is known of a delivery there is what the
// agent publishing it says: it reads its own broadcast back through the relay (the agent's relay-check.ts) and reports
// whether it came (`relay.announced`), so the delivery is live while that agent last said the relay has it, and its
// health is judged as any relay's (src/health/exposure.ts). A delivery no agent publishes, as one a browser publishes
// straight to the relay, has nobody set to watch it: it is unknown, here and to the status.

/**
 * Cloudflare's endpoint for draft 16 of MoQ Transport, which every location answers at. Not the one for draft 18,
 * which it recommends: there, a reader joining a broadcast others already read is told the catalog has no group yet
 * (`SUBSCRIBE_OK` with no largest), so is never sent the one there is, and plays nothing. Nor the one for draft 14,
 * which gave the moq CLI's readers nothing at all (both as of 2026-12-06).
 */
const RELAY = 'https://draft-16.cloudflare.mediaoverquic.com';

/** What a connection token says of itself, as far as this API reads it: its relay, what it may do, and its expiry. */
const ClaimsSchema = z.object({
  sub: z.string().min(1),
  operations: z.array(z.string()),
  exp: z.number()
});
type Claims = z.output<typeof ClaimsSchema>;

/** The token's claims, unverified: only Cloudflare can check its signature. Null for anything but such a token. */
function claimsOf(token: string): Claims | null {
  try {
    const parsed = ClaimsSchema.safeParse(decodeJwt(token));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const TokenSchema = z
  .string()
  .trim()
  .refine(token => claimsOf(token) !== null, 'Expected a connection token from the relay’s page in Cloudflare');
type Token = z.output<typeof TokenSchema>;

/** A relay's two connection tokens, as its page in Cloudflare gives them. */
const CloudflareMoqCredentialsSchema = z
  .strictObject({
    /** The token that publishes and subscribes: a publishing agent reads its own broadcast back with it. */
    publish: TokenSchema,
    /** The token that only subscribes, which every reader is given. */
    subscribe: TokenSchema
  })
  .superRefine((credentials, context) => {
    const publish = claimsOf(credentials.publish);
    const subscribe = claimsOf(credentials.subscribe);
    if (publish === null || subscribe === null) return;
    const publishes = (claims: Claims) => claims.operations.includes('publish');
    const subscribes = (claims: Claims) => claims.operations.includes('subscribe');
    if (!publishes(publish) || !subscribes(publish)) {
      context.addIssue({
        code: 'custom',
        path: ['publish'],
        message: 'Expected a token that publishes and subscribes'
      });
    }
    if (!subscribes(subscribe)) {
      context.addIssue({ code: 'custom', path: ['subscribe'], message: 'Expected a token that subscribes' });
    }
    // Every reader is given it: one that publishes would let any of them replace a stream.
    if (publishes(subscribe)) {
      context.addIssue({ code: 'custom', path: ['subscribe'], message: 'Expected a token that only subscribes' });
    }
    if (publish.sub !== subscribe.sub) {
      context.addIssue({ code: 'custom', path: ['subscribe'], message: 'Expected both tokens from the same relay' });
    }
  });
type CloudflareMoqCredentials = z.output<typeof CloudflareMoqCredentialsSchema>;

/** Which organisation's gateway is asked of. */
interface GatewayAt {
  organisationId: string;
  gatewayId: string;
}

/** The relay's tokens, read by trusted code: `gateway_unavailable` for a gateway registered with none fit. */
async function credentialsOf(request: GatewayAt): Promise<CloudflareMoqCredentials> {
  const stored = await selectGatewayCredentials(request.organisationId, request.gatewayId);
  const parsed = CloudflareMoqCredentialsSchema.safeParse(stored);
  if (!parsed.success) throw new ApiFailure('gateway_unavailable', { cause: parsed.error });
  return parsed.data;
}

export const cloudflareMoq = provider.organisation({
  name: 'Cloudflare MoQ',
  ingest: ['moq'],
  egress: ['moq'],
  // Nothing it reads is not secret: a relay is its tokens.
  settings: z.strictObject({}),
  credentials: CloudflareMoqCredentialsSchema,
  hosted: true,
  // No agent of the organisation's runs it: its health is what the agent publishing to it reports of its broadcast.
  agent: false,
  health: 'agent',
  // Publishers are admitted by the relay's own token, which ignores the stream's key. It is the organisation's,
  // copied from Cloudflare: a changed key changes nothing here, and the tokens change only when they are registered
  // again (`organisations.gateways.update`).
  admission: 'own',
  credentialsChanged: async () => {},
  // A relay is what its tokens are issued for, whichever of them it is registered with.
  identity: credentials => {
    const parsed = CloudflareMoqCredentialsSchema.safeParse(credentials);
    return parsed.success ? (claimsOf(parsed.data.subscribe)?.sub ?? null) : null;
  },
  live: request => reportedDeliveries(request.organisationId, request.deliveryIds, relayMetrics.announced),
  connect: async request => {
    const credentials = await credentialsOf(request);
    const token: Token = request.action === 'publish' ? credentials.publish : credentials.subscribe;
    const environment = useEnvironment();
    const now = environment.clock();
    const expires = (claimsOf(token)?.exp ?? 0) * 1000;
    if (expires <= now) throw new ApiFailure('gateway_unavailable', { cause: 'The relay’s token has expired' });
    // Asked again as any connection is, though the token is the same until it is registered again: that is when a
    // caller learns of the new one. Never later than the token itself admits.
    const renewBy = Math.min(expires, now + CONNECTION_LIFETIME_SECONDS * 1000);
    return {
      protocol: 'moq',
      relay: RELAY,
      // The relay is the organisation's alone, so a delivery's broadcast is named for it, beneath nothing.
      path: '',
      broadcast: `${request.delivery.id}/${HANG_BROADCAST}`,
      token,
      tokenIn: 'path',
      expiresAt: new Date(renewBy).toISOString()
    };
  }
});
