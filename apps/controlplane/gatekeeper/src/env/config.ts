import { arkenv } from '@arkenv/standard';
import { z } from 'zod';
import { connectLazily } from '../db/client.ts';
import { EndpointIdSchema } from '../grants/identifiers.ts';
import { loadMoqKeyring, type MoqKeyring } from '../moq/keys.ts';
import type { Clock, Environment } from './env.ts';

/**
 * The deployment's text bindings and secrets: under `nodejs_compat` they are also `process.env`, which ArkEnv reads.
 */
/** A text binding that may be left empty, which Workers text bindings are rather than unset. */
const optionalText = <Schema extends z.ZodType>(schema: Schema) =>
  z.preprocess(value => (value === '' ? undefined : value), schema.optional());

/** A MoQ relay gatekeeper places sessions on. */
const MoqRelaySchema = z.strictObject({
  /** How the relay names itself on callbacks: its `[stats] node` (fleet's machine ID). */
  node: z.string().min(1).max(64),
  /** Where its holders dial it. */
  url: z.url(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  /** The load it has been measured to carry safely, in kbit/s; its budgets are fractions of it. */
  capacity_kbps: z.int().positive()
});
export type MoqRelay = z.output<typeof MoqRelaySchema>;

/** An Iroh relay: one of those that can be the one in use. */
const IrohRelaySchema = z.strictObject({
  /** How its admission callouts name it, as their `node` query parameter (fleet's machine ID). */
  node: z.string().min(1).max(64),
  /** Its own URL, whichever relay the shared name points at: where it is asked whether it answers. */
  url: z.url(),
  /** Its IPv4 address, which the shared name's A record is given while it is the one in use. */
  address: z.ipv4()
});
export type IrohRelay = z.output<typeof IrohRelaySchema>;

/** A machine's private listeners, each by the name of the Worker binding that reaches it; absent where it has none. */
const MachineServicesSchema = z.strictObject({
  /** The machine's node name: its MoQ relay's, and its Iroh relay's. */
  node: z.string().min(1).max(64),
  /** Its Netdata, which measures the machine. */
  netdata: z.string().min(1).optional(),
  /** Its Iroh relay's metrics. */
  iroh: z.string().min(1).optional(),
  /** Its MoQ relay's internal listener (`/nodes`, the links it dials). */
  moq: z.string().min(1).optional()
});
export type MachineServices = z.output<typeof MachineServicesSchema>;

/** A soft and a hard limit on a share of a machine, as fractions of the whole. */
const LimitSchema = z
  .strictObject({ soft: z.number().gt(0).max(1), hard: z.number().gt(0).max(1) })
  .refine(limit => limit.soft <= limit.hard, { message: 'The soft limit must not exceed the hard limit' });
export type Limit = z.output<typeof LimitSchema>;

/** A session kind's weight, in kbit/s. */
const WeightSchema = z.int().min(0).max(1_000_000);
export type Weight = z.output<typeof WeightSchema>;

/**
 * The deployment's text bindings and secrets: under `nodejs_compat` they are also `process.env`, which ArkEnv reads.
 */
export const config = {
  /** Endpoint IDs never admitted to the Iroh relay, as a JSON array. */
  DENIED_IROH_ENDPOINTS: z.array(EndpointIdSchema),
  /** The environment-specific ceiling on issued credential lifetimes, in seconds. */
  MAX_CREDENTIAL_LIFETIME_SECONDS: z.int().min(1).max(86_400),
  /** The control plane's MoQ signing key set; see .dev.vars.example. */
  MOQ_SIGNING_KEYS: z.string(),
  /**
   * The MoQ relays, as a JSON array: gatekeeper places each credential on one of them (src/placement/). Every relay
   * still admits every token, since each asks gatekeeper.
   */
  MOQ_RELAYS: z
    .array(MoqRelaySchema)
    .min(1)
    .refine(relays => new Set(relays.map(relay => relay.node)).size === relays.length, {
      message: 'Duplicate relay node'
    }),
  /**
   * Each relay's budgets, as fractions of its capacity: placement passes over a relay above `soft`, and nothing is
   * placed or admitted that would take a relay above `hard`.
   */
  MOQ_BUDGET: z
    .strictObject({ soft: z.number().gt(0).max(1), hard: z.number().gt(0).max(1) })
    .refine(budget => budget.soft <= budget.hard, { message: 'The soft budget must not exceed the hard budget' }),
  /**
   * Each relay machine's limits beside its budgets, on the CPU and the memory it was last read to be using
   * (src/relays/machines.ts): placement passes over a relay whose machine is above `soft`, and nothing is placed on or
   * admitted to one above `hard`. A machine with no recent reading has no such limits.
   */
  MOQ_RESOURCE_LIMITS: z.strictObject({ cpu: LimitSchema, memory: LimitSchema }),
  /** Each relay machine's private listeners, as a JSON array: the bindings the scheduled run reads them through. */
  MACHINE_SERVICES: z.array(MachineServicesSchema),
  /**
   * Where a MoQ relay's internal listener is reached without a binding, as a JSON array of each node and its base URL:
   * local development and tests, where no machine has a tunnel. A relay with a `moq` binding in `MACHINE_SERVICES` is
   * read through that instead.
   */
  MOQ_INTERNAL_URLS: z.array(z.strictObject({ node: z.string().min(1).max(64), url: z.url() })),
  /** The load each kind of session is expected to put on its relay, in kbit/s. */
  MOQ_SESSION_WEIGHTS: z.strictObject({
    publisher: WeightSchema,
    viewer: WeightSchema,
    monitor: WeightSchema,
    stats: WeightSchema
  }),
  /** How often relays re-ask about each live session. */
  MOQ_REVALIDATE_SECONDS: z.int().min(1).max(3_600),
  /** How long a session may go without revalidating before it no longer counts and its relay is taken as silent. */
  MOQ_SILENCE_SECONDS: z.int().min(1).max(86_400),
  /** How long a placed credential's weight is held on its relay before any session of it connects. */
  MOQ_RESERVATION_SECONDS: z.int().min(1).max(3_600),
  /** What `Retry-After` a refusal for want of relay headroom carries. */
  MOQ_BUSY_RETRY_SECONDS: z.int().min(1).max(3_600),
  /** The Iroh relay an Iroh lease admits the endpoint to, and where every endpoint finds every other. */
  IROH_RELAY_URL: z.url(),
  /**
   * Every Iroh relay behind `IROH_RELAY_URL`, the first being the one in use until another takes over. Iroh relays
   * are independent, so only one is used at a time: with two or more, the scheduled run moves the name to another
   * when the one in use stops answering, and only the one in use admits endpoints (src/relays/iroh-active.ts). Empty
   * where the URL names one relay directly, as in local development.
   */
  IROH_RELAYS: z
    .array(IrohRelaySchema)
    .refine(relays => new Set(relays.map(relay => relay.node)).size === relays.length, {
      message: 'Duplicate relay node'
    }),
  /** The DNS record `IROH_RELAY_URL`'s hostname resolves by, which gatekeeper rewrites: its Cloudflare zone and name. */
  IROH_DNS_ZONE_ID: optionalText(z.string().min(1)),
  IROH_DNS_NAME: optionalText(z.string().min(1)),
  /** A Cloudflare API token that may edit that zone's DNS records. Without it the name is never moved. */
  CLOUDFLARE_DNS_TOKEN: optionalText(z.string().min(1)),
  /** Relay credentials. Empty ones match nothing, so that relay is refused. */
  IROH_RELAY_TOKEN: z.string(),
  MOQ_RELAY_TOKEN: z.string(),
  /**
   * The Cloudflare Access team domain (`https://<team>.cloudflareaccess.com`) and the admin application's audience
   * tag. Together they admit administrators to `/admin`, whose Access JWT gatekeeper verifies itself.
   */
  ACCESS_TEAM_DOMAIN: optionalText(z.url()),
  ACCESS_AUD: optionalText(z.string().min(1)),
  /**
   * Local development only: every admin request acts as this identity, without Access. Refused alongside Access, and
   * never declared for a deployed stack.
   */
  ADMIN_DEV_IDENTITY: optionalText(z.string().min(1))
};

/** The variables, with the checks that span more than one. */
const parse = () => {
  const parsed = arkenv(config, { arrayFormat: 'json' });
  if (parsed.MOQ_SILENCE_SECONDS <= parsed.MOQ_REVALIDATE_SECONDS) {
    throw new Error('MOQ_SILENCE_SECONDS must exceed MOQ_REVALIDATE_SECONDS');
  }
  if ((parsed.ACCESS_TEAM_DOMAIN === undefined) !== (parsed.ACCESS_AUD === undefined)) {
    throw new Error('ACCESS_TEAM_DOMAIN and ACCESS_AUD are set together');
  }
  if (parsed.ADMIN_DEV_IDENTITY !== undefined && parsed.ACCESS_TEAM_DOMAIN !== undefined) {
    throw new Error('ADMIN_DEV_IDENTITY is for local development and cannot be set alongside Cloudflare Access');
  }
  return parsed;
};

export type Variables = ReturnType<typeof parse>;

/** What the Worker binds beside its variables. Resolved by the entrypoint, the only module that touches Workers APIs. */
export interface Bindings {
  /** Where gatekeeper's Postgres role connects: the `HYPERDRIVE` binding. */
  database: string;
  /** The Worker's static assets (the admin UI), absent where none were built. */
  assets?: StaticAssets;
  /** The private service bound as `name` (`MACHINE_SERVICES`), or undefined where nothing is: local development. */
  privateService?: (name: string) => PrivateService | undefined;
}

/** A private listener as a VPC service binding reaches it: only the path and query of the URL choose anything. */
export interface PrivateService {
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

/** Static assets as the `ASSETS` binding serves them: a request in, the matching file out. */
export interface StaticAssets {
  fetch(request: Request): Promise<Response>;
}

// Isolate-wide state: the imported signing keys outlive individual requests.
let moqKeyring: Promise<MoqKeyring> | undefined = undefined;

export const services = (variables: Variables, bindings: Bindings) => {
  /*
    This is where we initialise all clients that use some configuration from the environment.
    This is useful because we can fail fast, not initialise clients that are not needed and
    ensure we make only one client for each service.

    A Worker cannot share I/O between requests, so this runs once per request (or scheduled run),
    and the database connects on first use: requests that never touch storage never open a connection.
  */

  // Required clients
  const connection = connectLazily(bindings.database);

  const moqKeys = () => {
    if (moqKeyring === undefined) moqKeyring = loadMoqKeyring(variables.MOQ_SIGNING_KEYS);
    return moqKeyring;
  };

  const clock: Clock = Date.now;

  return {
    database: connection.database,
    clock,
    moqKeys,
    assets: bindings.assets,
    privateService: (name: string) => bindings.privateService?.(name),
    close: connection.close
  };
};

// Parsed on first use and kept for the isolate. A failed parse keeps nothing, so every request fails the same way.
let variables: Variables | undefined = undefined;

/** One request's (or scheduled run's) environment, and `close` to end its connection once the work is done. */
export const createEnvironment = (bindings: Bindings) => {
  if (variables === undefined) variables = parse();
  const { close, ...clients } = services(variables, bindings);
  const environment: Environment = { variables, ...clients };
  return { environment, close };
};
