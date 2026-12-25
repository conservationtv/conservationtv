import { bindings, defineConfig, exports } from 'cf/config';
import { z } from 'zod';
import { LOCAL_POOLED_ADMIN_DATABASE_URL, LOCAL_POOLED_APP_DATABASE_URL } from './src/db/local.ts';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };

// The Worker name, bindings and text bindings for uploaded versions come from the studio Pulumi stack
// (../infrastructure): set STACK_OUTPUT_JSON to its `pulumi stack output --json` when uploading. Local development uses
// the docker-compose PgBouncer through both bindings, as the two Postgres roles umbrella needs, and the environment's
// text bindings over the localhost defaults. The custom domain is applied by that stack.
const StackOutputsSchema = z.object({
  api: z.object({
    workerName: z.string(),
    adminHyperdriveId: z.string(),
    appHyperdriveId: z.string(),
    cacheId: z.string(),
    mediaBucket: z.string(),
    appUrl: z.url(),
    webOrigins: z.array(z.url()).nonempty(),
    gatekeeperUrl: z.url(),
    twitchClientId: z.string().min(1)
  })
});
type StackOutputs = z.output<typeof StackOutputsSchema>;
const placeholderHyperdriveIds = { admin: '00000000000000000000000000000001', app: '00000000000000000000000000000002' };
const placeholderCacheId = '00000000000000000000000000000003';
const stack: StackOutputs['api'] | undefined = process.env.STACK_OUTPUT_JSON
  ? StackOutputsSchema.parse(JSON.parse(process.env.STACK_OUTPUT_JSON)).api
  : undefined;

/**
 * The secrets gateway hostnames need (src/gateways/certificates.ts), declared only where `GATEWAY_DOMAIN` is set: every
 * declared secret must be uploaded with each version, which releases without the domain don't do (#90), and `cf dev`
 * hands the Worker only the secrets that are declared, from .dev.vars or .dev.vars.<mode>.
 */
const gatewayCertificateSecrets = process.env.GATEWAY_DOMAIN
  ? { CLOUDFLARE_API_TOKEN: bindings.secret(), ACME_ACCOUNT_KEY: bindings.secret() }
  : undefined;

/**
 * How emails reach people (src/email/mailer.ts): every stack sends them; local development logs them unless the
 * environment says `EMAIL_DELIVERY=send`, which sends real email through the account's `MAIL` binding.
 */
const emailDelivery = stack ? 'send' : (process.env.EMAIL_DELIVERY ?? 'log');
/** The address emails are sent from, on the zone's mail.conservation.tv sending subdomain. */
const mailFrom = 'noreply@mail.conservation.tv';

/** Each stack's own Worker: `studio-api` for prod, `studio-api-<stack>` otherwise. */
const workerName = stack?.workerName ?? 'studio-api';

export default defineConfig({
  worker: {
    name: workerName,
    compatibilityDate: '2026-09-25',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint,
    // contracts/ (see vite.config.ts) as static assets, for the operation manifest, the published OpenAPI document and
    // the show's bundle. Every request still goes to the Worker first, so all are served through its CORS policy:
    // browsers fetch them cross-origin, revalidating with If-None-Match, which needs a preflight. No HTML handling: the
    // frame page is served at frames.html, as its sources name it, rather than redirected to a path without the
    // extension.
    assets: { runWorkerFirst: true, htmlHandling: 'none' },
    exports: {
      /** Each show, by its ID, composed and followed over WebSockets; see src/shows/host.tsx. */
      ShowHost: exports.durableObject({ storage: 'sqlite' }),
      /** Each reporting device's health, by its ID: its batches judged from what it keeps; see src/health/reporter-host.ts. */
      ReporterHost: exports.durableObject({ storage: 'sqlite' }),
      /**
       * Each organisation's health, by its ID: its states kept and what lapses noticed; see
       * src/health/organisation-host.ts.
       */
      OrganisationHealthHost: exports.durableObject({ storage: 'sqlite' }),
      /**
       * Each organisation's controller, by its ID: its agents heard over WebSockets, and which device holds which work
       * decided; see src/control/host.ts.
       */
      OrganisationControlHost: exports.durableObject({ storage: 'sqlite' })
    },
    env: {
      /**
       * The static assets: contracts/operations.json and contracts/openapi.json at their names, and the show's bundle
       * under /show/ (src/app.ts).
       */
      ASSETS: bindings.assets(),
      /** Which version of the Worker this is: what an isolate keeps of its assets is kept by it (src/shows/broadcast.ts). */
      CF_VERSION_METADATA: bindings.versionMetadata(),
      /** The owning role: migrations, Better Auth's tables, and grant management. Never used for request queries. */
      HYPERDRIVE_ADMIN: bindings.hyperdrive({
        id: stack?.adminHyperdriveId ?? placeholderHyperdriveIds.admin,
        dev: { connectionString: LOCAL_POOLED_ADMIN_DATABASE_URL }
      }),
      /** The application role request sessions run as; row-level security applies to everything it does. */
      HYPERDRIVE_APP: bindings.hyperdrive({
        id: stack?.appHyperdriveId ?? placeholderHyperdriveIds.app,
        dev: { connectionString: LOCAL_POOLED_APP_DATABASE_URL }
      }),
      /** The key-value cache (src/cache/cache.ts): Twitch connection state until its callback. Local in development. */
      CACHE: bindings.kv({ id: stack?.cacheId ?? placeholderCacheId }),
      /** The files the studio keeps (src/media/media.ts): camera presets' thumbnails. Local in development. */
      MEDIA: bindings.r2({ name: stack?.mediaBucket ?? 'studio-api-media' }),
      /** Better Auth's signing secret; see .dev.vars.example. */
      BETTER_AUTH_SECRET: bindings.secret(),
      /** The master key for encrypted columns and blind indexes; see .dev.vars.example. */
      FIELD_KEY: bindings.secret(),
      /**
       * Where this API is served: Better Auth's base URL. The environment can override
       * the localhost default, e.g. to serve dev over Tailscale for testing on a phone.
       */
      APP_URL: bindings.text(stack?.appUrl ?? process.env.APP_URL ?? 'http://localhost:6421'),
      /**
       * Comma-separated browser origins allowed to call the API with credentials; the first is the studio web app.
       * Overridable from the environment, as APP_URL is.
       */
      WEB_ORIGINS: bindings.text(stack?.webOrigins.join(',') ?? process.env.WEB_ORIGINS ?? 'http://localhost:6420'),
      /**
       * The control plane that names the relays and admits devices to them: the local controlplane's gatekeeper
       * (apps/controlplane/gatekeeper) unless the environment overrides it, as `pnpm dev:staging` does.
       */
      GATEKEEPER_URL: bindings.text(stack?.gatekeeperUrl ?? process.env.GATEKEEPER_URL ?? 'http://localhost:6422'),
      /** The control plane environment's consumer token; see .dev.vars.example. */
      GATEKEEPER_TOKEN: bindings.secret(),
      /**
       * Optional: the zone MediaMTX gateways get hostnames and certificates in, its Cloudflare zone, and the ACME
       * directory; see .dev.vars.example. Empty text leaves gateways without hostnames. Their secrets,
       * `CLOUDFLARE_API_TOKEN` and `ACME_ACCOUNT_KEY`, are declared only beside it (`gatewayCertificateSecrets`).
       */
      GATEWAY_DOMAIN: bindings.text(process.env.GATEWAY_DOMAIN ?? ''),
      ...gatewayCertificateSecrets,
      /** The Twitch application channels are connected through, and its secret; see .dev.vars.example. */
      TWITCH_CLIENT_ID: bindings.text(stack?.twitchClientId ?? process.env.TWITCH_CLIENT_ID ?? ''),
      TWITCH_CLIENT_SECRET: bindings.secret(),
      CLOUDFLARE_ZONE_ID: bindings.text(process.env.CLOUDFLARE_ZONE_ID ?? ''),
      ACME_DIRECTORY_URL: bindings.text(
        process.env.ACME_DIRECTORY_URL ?? 'https://acme-staging-v02.api.letsencrypt.org/directory'
      ),
      /** How emails reach people: `send` through `MAIL`, or `log` to the Worker's log; see `emailDelivery`. */
      EMAIL_DELIVERY: bindings.text(emailDelivery),
      /** The address emails are sent from: the only one `MAIL` may send as. */
      MAIL_FROM: bindings.text(mailFrom),
      /**
       * Cloudflare Email Sending from mail.conservation.tv, the zone's sending subdomain. Local development reaches the
       * real one only when it sends (`EMAIL_DELIVERY=send`), which needs `CLOUDFLARE_ACCOUNT_ID` set to the zone's
       * account when `cf` is signed in to more than one.
       */
      MAIL: bindings.sendEmail({
        allowedSenderAddresses: [mailFrom],
        dev: { remote: emailDelivery === 'send' }
      })
    }
  }
});
