import { arkenv } from '@arkenv/standard';
import { bearer, Client as GatekeeperClient } from '@conservationtv/controlplane-sdk';
import type { Principal } from '@conservationtv/umbrella';
import { z } from 'zod';
import { authorization } from '../access.ts';
import { createAuth, type Auth } from '../auth/auth.ts';
import { otpDelivery } from '../auth/otp.tsx';
import type { Cache } from '../cache/cache.ts';
import type { Media } from '../media/media.ts';
import { connectLazily } from '../db/client.ts';
import { mailer, type MailBinding } from '../email/mailer.ts';
import { certificateIssuer, type CertificateIssuer } from '../gateways/certificates.ts';
import type { Broadcasts } from '../shows/broadcast.ts';
import type { Tracer } from '../tracing/trace.ts';
import type { Background, Clock, Environment } from './env.ts';

/** A text binding that may be left empty, which Workers text bindings are rather than unset. */
const optionalText = <Schema extends z.ZodType>(schema: Schema) =>
  z.preprocess(value => (value === '' ? undefined : value), schema.optional());

/**
 * The deployment's text bindings and secrets: under `nodejs_compat` they are also `process.env`, which ArkEnv reads.
 */
export const config = {
  APP_URL: z.url(),
  WEB_ORIGINS: z.array(z.url()).nonempty(),
  GATEKEEPER_URL: z.url(),
  GATEKEEPER_TOKEN: z.string().min(1),
  GATEWAY_DOMAIN: optionalText(z.string().regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u, 'a bare domain name')),
  CLOUDFLARE_ZONE_ID: optionalText(z.string().min(1)),
  CLOUDFLARE_API_TOKEN: z.string().min(1).optional(),
  ACME_DIRECTORY_URL: optionalText(z.url()),
  ACME_ACCOUNT_KEY: z.string().min(1).optional(),
  TWITCH_CLIENT_ID: z.string().min(1),
  TWITCH_CLIENT_SECRET: z.string().min(1),
  EMAIL_DELIVERY: z.enum(['log', 'send']),
  /** The address emails are sent from, the only one the `MAIL` binding may send as. */
  MAIL_FROM: z.email(),
  BETTER_AUTH_SECRET: z.string().min(32),
  FIELD_KEY: z
    .base64()
    .transform(text => new Uint8Array(Buffer.from(text, 'base64')))
    .refine(key => key.length === 32, 'FIELD_KEY must be 32 bytes of base64')
};

export type Variables = ReturnType<typeof arkenv<typeof config>>;

/** What the Worker binds beside its variables. Resolved by the entrypoint, the only module that touches Workers APIs. */
export interface Bindings {
  admin: string;
  app: string;
  cache: Cache;
  media: Media;
  broadcasts: Broadcasts;
  background: Background;
  assets: StaticAssets;
  tracing: Tracer;
  mail: MailBinding;
}

/** Static assets as the `ASSETS` binding serves them: a request in, the matching file (or a 304) out. */
export interface StaticAssets {
  fetch(request: Request): Promise<Response>;
}

export const services = (variables: Variables, bindings: Bindings) => {
  /*
    This is where we initialise all clients that use some configuration from the environment.
    This is useful because we can fail fast, not initialise clients that are not needed and
    ensure we make only one client for each service.

    A Worker cannot share I/O between requests, so this runs once per request, and every client
    that connects opens on first use: requests that never touch storage never open a connection.
  */

  const gatewayCertificates: CertificateIssuer | undefined = certificateIssuer(variables);

  const gatekeeper = (() => {
    const url = variables.GATEKEEPER_URL;
    const token = variables.GATEKEEPER_TOKEN;
    let client: Promise<GatekeeperClient> | undefined = undefined;
    return {
      client: () => {
        if (client === undefined) client = connectGatekeeper(url, token);
        return client;
      }
    };
  })();

  const mail = mailer(variables, bindings.mail);

  const admin = connectLazily(bindings.admin, 'admin', bindings.tracing);
  const app = connectLazily(bindings.app, 'app', bindings.tracing);

  const session = async (principal: Principal) => authorization.as(await app.database(), principal);

  // Better Auth owns its tables, so it is built over the admin connection.
  let pendingAuth: Promise<Auth> | undefined = undefined;
  const auth = () => {
    if (pendingAuth === undefined)
      pendingAuth = admin.database().then(database =>
        createAuth({
          database,
          access: authorization.access(database),
          variables,
          deliverOtp: otpDelivery(mail),
          background: bindings.background
        })
      );
    return pendingAuth;
  };

  const clock: Clock = Date.now;

  return {
    clock,
    background: bindings.background,
    admin: admin.database,
    app: app.database,
    session,
    auth,
    cache: bindings.cache,
    media: bindings.media,
    assets: bindings.assets,
    broadcasts: bindings.broadcasts,
    tracing: bindings.tracing,
    mail,
    gatekeeper,
    gatewayCertificates,
    close: () => Promise.all([admin.close(), app.close()])
  };
};

const connectGatekeeper = async (url: string, token: string) => {
  const client = new GatekeeperClient({ baseUrl: url, auth: bearer(token) });
  await client.handshake();
  return client;
};

// Parsed on first use and kept for the isolate. A failed parse keeps nothing, so every request fails the same way.
let variables: Variables | undefined = undefined;

/** One request's environment, and `close` to end its connections once the response is sent. */
export const createEnvironment = (bindings: Bindings) => {
  if (variables === undefined) variables = arkenv(config);
  const { close, ...clients } = services(variables, bindings);
  const environment: Environment = { variables, ...clients };
  return { environment, close };
};
