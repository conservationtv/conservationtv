import * as cloudflare from '@pulumi/cloudflare';
import * as planetscale from '@pulumi/planetscale';
import * as pulumi from '@pulumi/pulumi';
import * as random from '@pulumi/random';

const config = new pulumi.Config();
const stack = pulumi.getStack();
const zoneId = config.require('zoneId');
const apiDomain = config.require('apiDomain');
const appUrl = `https://${apiDomain}`;
const webDomain = config.require('webDomain');
// The web app's origin: the API trusts it, and hosts the device approval page there.
const webOrigin = `https://${webDomain}`;
// Account-wide names: prod keeps the bare names, other stacks (staging, preview) are suffixed with their name.
const accountNameOf = (owner: string, name: string) => (owner === 'prod' ? name : `${name}-${owner}`);
const accountName = (name: string) => accountNameOf(stack, name);
const apiWorkerName = accountName('studio-api');
const webWorkerName = accountName('studio-web');
const accountId = cloudflare.getZoneOutput({ zoneId }).account.id;

// A stack may be a clone of another (`cloneOf`): the preview stack clones staging. A clone shares that stack's
// controlplane and secrets, and its database is a branch of that stack's, restored from it as of `restorePoint`.
const cloneOf = config.get('cloneOf');

// This stack's own last outputs, which an unset `apiVersion`, `webVersion` or `restorePoint` falls back to.
const previousOutputs = new pulumi.StackReference(`${pulumi.getOrganization()}/${pulumi.getProject()}/${stack}`);
// SAFETY: callers name one of this stack's own outputs, exported below with the shape they read it as (or absent
// before the first update).
const previousOutput = async <T>(output: string) =>
  (await previousOutputs.getOutputDetails(output)).value as T | undefined;

/** What this stack reads of the controlplane stack's `gatekeeper` output. */
interface ControlplaneGatekeeper {
  domain: string;
}

// The controlplane stack of the same name (a clone's source's): its gatekeeper names the relays and admits devices to
// them, and trusts whoever holds its consumer token. Its `pulumi up` must have run first.
const controlplane = new pulumi.StackReference(`${pulumi.getOrganization()}/controlplane/${cloneOf ?? stack}`);
// SAFETY: the controlplane stack exports `gatekeeper` with its domain.
const controlplaneGatekeeper = controlplane.requireOutput('gatekeeper') as pulumi.Output<ControlplaneGatekeeper>;
const gatekeeperUrl = pulumi.interpolate`https://${controlplaneGatekeeper.domain}`;
// SAFETY: the controlplane stack exports each consumer's token by namespace, and names this stack's consumer after it.
const gatekeeperTokens = controlplane.requireOutput('gatekeeperConsumerTokens') as pulumi.Output<
  Record<string, string>
>;
const gatekeeperToken = gatekeeperTokens.apply(tokens => {
  const token = tokens[stack];
  if (token === undefined) throw new Error(`The controlplane stack has no ${stack} consumer`);
  return token;
});

// The studio API's Worker and the resources its versions bind. Versions are uploaded from the API's build; this stack
// routes traffic to the one tagged `apiVersion` once that is set.
const apiWorker = new cloudflare.Worker('studio-api', {
  accountId,
  name: apiWorkerName,
  // Traces as well as logs: the runtime's spans, with the API's own attributes on each request's and a span for each
  // transaction (../api/src/tracing/trace.ts). Kept in Workers Observability; audit entries name their trace.
  observability: { enabled: true, traces: { enabled: true, persist: true } },
  subdomain: { enabled: false }
});
// The web app's Worker. Its versions carry the app's build as static assets and serve the configuration it reads at
// runtime (`web` below) as /config.js; they are uploaded from ../web/worker, and deployed, like the API's.
const webWorker = new cloudflare.Worker('studio-web', {
  accountId,
  name: webWorkerName,
  observability: { enabled: true },
  subdomain: { enabled: false }
});
const cache = new cloudflare.WorkersKvNamespace('studio-api-cache', {
  accountId,
  title: accountName('studio-api-cache')
});
// The files the studio API keeps: camera presets' thumbnails. Read and written only through the API's `MEDIA` binding.
const media = new cloudflare.R2Bucket('studio-api-media', {
  accountId,
  name: accountName('studio-api-media')
});

/** What this stack reads of its own `database` output. */
interface DeployedDatabase {
  restorePoint?: string;
}

// A clone's database is restored as of `restorePoint`, which must be at least five minutes old. Each preview release
// sets it to then; otherwise this keeps the point restored now, so a plain `pulumi up` never restores the clone again.
const restorePoint = cloneOf
  ? (config.get('restorePoint') ?? (await previousOutput<DeployedDatabase>('database'))?.restorePoint)
  : undefined;
if (cloneOf && !restorePoint) throw new Error(`Set restorePoint: the time to restore ${cloneOf}'s database as of`);

const planetscaleOrganization = config.require('planetscaleOrganization');
const databaseBranch = cloneOf
  ? // A development branch (PS-DEV, single-node) of the source's database, restored from its main branch. A new
    // restore point replaces it: deleted first, since the new branch takes the same name. Its roles and the KV cache
    // are its own, but the data is the source's, sealed under the source's `FIELD_KEY` (below). The restore does not
    // carry the cluster's parameters, and setting any resets the rest to PlanetScale's defaults, so TimescaleDB is
    // preloaded here; see the README.
    new planetscale.PostgresBranch(
      'studio-database-clone',
      {
        organization: planetscaleOrganization,
        database: accountNameOf(cloneOf, 'studio'),
        name: stack,
        parentBranch: 'main',
        restorePoint,
        region: 'aws-eu-west-2',
        clusterSize: config.get('databaseClusterSize') ?? 'PS_DEV_AWS_X86',
        parameters: { pgconf: { shared_preload_libraries: 'timescaledb' } },
        deletionProtected: false
      },
      // `restorePoint` is write-only: the bridge keeps no value of it to compare, so never replaces the branch for it.
      // Pulumi does, by the value itself.
      { deleteBeforeReplace: true, replacementTrigger: restorePoint }
    )
  : // The studio's PlanetScale Postgres database in London, beside gatekeeper's. Creating its main branch creates the
    // database. PS-5, the default, runs as HA (a primary and two replicas): the provider cannot choose single-node.
    // TimescaleDB must be enabled in the cluster's configuration before the first migration; see the README.
    new planetscale.PostgresBranch(
      'studio-database',
      {
        organization: planetscaleOrganization,
        database: accountName('studio'),
        name: 'main',
        region: 'aws-eu-west-2',
        clusterSize: config.get('databaseClusterSize') ?? 'PS_5_AWS_X86',
        deletionProtected: true
      },
      { protect: true }
    );
// A branch's roles go with it, so a restored clone needs new ones. The restore brings the source's along too, under
// the same names (a role's `name` is only PlanetScale's label for it), so a clone's are named for its stack.
const databaseRole = (name: string, inheritedRoles: string[]) =>
  new planetscale.PostgresBranchRole(
    `studio-database-${name}`,
    {
      organization: planetscaleOrganization,
      database: databaseBranch.database,
      branch: databaseBranch.name,
      name: cloneOf ? `${name}_${stack}` : name,
      inheritedRoles
    },
    { replaceWith: [databaseBranch] }
  );
// Umbrella needs two roles. The owning role runs migrations, so it owns every table, and serves Better Auth and grants.
// Request sessions log in as the application role, which holds nothing of its own: after migrating, the release makes
// it a member of `studio_app`, which the migrations create and grant to, so row-level security applies to everything it
// does.
const adminRole = databaseRole('studio', ['postgres']);
const appRole = databaseRole('studio_app', []);

// Query caching is disabled: request sessions read under row-level security, and grants must take effect at once.
const hyperdrive = (name: string, role: planetscale.PostgresBranchRole) =>
  new cloudflare.HyperdriveConfig(`studio-api-${name}`, {
    accountId,
    name: accountName(`studio-api-${name}`),
    origin: {
      scheme: 'postgres',
      host: role.accessHostUrl,
      port: 5432,
      database: role.databaseName,
      user: role.username,
      password: role.password
    },
    caching: { disabled: true },
    // Hyperdrive keeps the connections it opens, idle, for reuse: unbounded, the two configs fill the branch's 25
    // (22 for non-superusers), leaving none for the release's migrations. Both together stay well under that.
    originConnectionLimit: 8
  });
const adminHyperdrive = hyperdrive('admin', adminRole);
const appHyperdrive = hyperdrive('app', appRole);

/** The secrets a stack generates for itself, and a clone shares with its source. */
interface OwnSecrets {
  BETTER_AUTH_SECRET: string;
  FIELD_KEY: string;
}

const generateSecrets = (): pulumi.Output<OwnSecrets> => {
  const betterAuthSecret = new random.RandomBytes('better-auth-secret', { length: 32 });
  // Every encrypted column is sealed under this key, and nothing re-seals them yet: replacing it loses that data.
  const fieldKey = new random.RandomBytes('field-key', { length: 32 }, { protect: true });
  return pulumi.output({ BETTER_AUTH_SECRET: betterAuthSecret.base64, FIELD_KEY: fieldKey.base64 });
};
// A clone's data is its source's, so it needs the source's `FIELD_KEY`: that stack's `pulumi up` must have run first.
const cloneSource = cloneOf
  ? new pulumi.StackReference(`${pulumi.getOrganization()}/${pulumi.getProject()}/${cloneOf}`)
  : undefined;
const ownSecrets = cloneSource
  ? // SAFETY: the source stack is this program's, which exports `apiSecrets` with these among them.
    (cloneSource.requireOutput('apiSecrets') as pulumi.Output<OwnSecrets>).apply(
      ({ BETTER_AUTH_SECRET, FIELD_KEY }) => ({
        BETTER_AUTH_SECRET,
        FIELD_KEY
      })
    )
  : generateSecrets();

/** What a clone reads of its source's `api` output, and of its `apiSecrets`. */
interface SourceApi {
  twitchClientId: string;
}
interface SourceTwitchSecret {
  TWITCH_CLIENT_SECRET: string;
}

// The Twitch application channels are connected through, from the stack's config: `twitchClientId`, and the secret
// `twitchClientSecret`. Its redirect URLs must include this stack's `<appUrl>/channels/twitch/callback`. A clone uses
// its source's, so that app must also redirect to the clone.
const twitchClientId = cloneSource
  ? // SAFETY: the source stack is this program's, which exports `api` with `twitchClientId`.
    (cloneSource.requireOutput('api') as pulumi.Output<SourceApi>).apply(source => source.twitchClientId)
  : pulumi.output(config.require('twitchClientId'));
const twitchClientSecret = cloneSource
  ? // SAFETY: the source stack is this program's, which exports `apiSecrets` with `TWITCH_CLIENT_SECRET`.
    (cloneSource.requireOutput('apiSecrets') as pulumi.Output<SourceTwitchSecret>).apply(
      secrets => secrets.TWITCH_CLIENT_SECRET
    )
  : config.requireSecret('twitchClientSecret');

/** What this stack reads of its own `api` and `web` outputs. */
interface DeployedWorker {
  versionTag?: string;
}

// Each Worker's versions are uploaded with a tag (`cf workers versions create --tag`), like an image tag. CI sets
// `apiVersion` and `webVersion` for each release; otherwise this keeps the versions deployed now, read from the stack's
// last outputs, so a plain `pulumi up` never rolls either back or removes its deployment. Each is unset before its
// Worker's first upload, which needs the Worker and the bindings above to exist.
const deployedTag = async (output: 'api' | 'web') => (await previousOutput<DeployedWorker>(output))?.versionTag;

/** Routes all of `worker`'s traffic to its version tagged `tag`, serves it on `hostname`, and returns the version's id. */
const deploy = (name: string, worker: cloudflare.Worker, hostname: string, tag: string) => {
  const versionId = cloudflare.getWorkerVersionsOutput({ accountId, workerId: worker.name }).results.apply(versions => {
    // A tag can be uploaded more than once; the latest upload wins.
    const [latest] = versions.filter(v => v.annotations.workersTag === tag).sort((a, b) => b.number - a.number);
    if (!latest) throw new Error(`No ${name} version is tagged ${tag}; upload it first`);
    return latest.id;
  });
  const deployment = new cloudflare.WorkersDeployment(name, {
    accountId,
    scriptName: worker.name,
    strategy: 'percentage',
    versions: [{ versionId, percentage: 100 }],
    annotations: { workersMessage: `Deploy ${tag}` }
  });
  // Cloudflare only attaches domains to a Worker that has a deployment.
  new cloudflare.WorkersCustomDomain(
    name,
    { accountId, zoneId, hostname, service: worker.name },
    { dependsOn: deployment }
  );
  return versionId;
};

const apiVersion = config.get('apiVersion') ?? (await deployedTag('api'));
const apiVersionId = apiVersion ? deploy('studio-api', apiWorker, apiDomain, apiVersion) : undefined;
const webVersion = config.get('webVersion') ?? (await deployedTag('web'));
const webVersionId = webVersion ? deploy('studio-web', webWorker, webDomain, webVersion) : undefined;

/** The studio API's build settings, read from STACK_OUTPUT_JSON. */
export const api = {
  workerName: apiWorkerName,
  versionTag: apiVersion,
  versionId: apiVersionId,
  adminHyperdriveId: adminHyperdrive.id,
  appHyperdriveId: appHyperdrive.id,
  cacheId: cache.id,
  mediaBucket: media.name,
  appUrl,
  webOrigins: [webOrigin],
  gatekeeperUrl,
  twitchClientId
};
/** The studio web Worker's build settings, read from STACK_OUTPUT_JSON: `apiUrl` is served to the app as /config.js. */
export const web = {
  workerName: webWorkerName,
  versionTag: webVersion,
  versionId: webVersionId,
  apiUrl: appUrl
};
/** Every studio API secret binding, uploaded with each version through `--secrets-file`. */
export const apiSecrets = pulumi.secret(
  pulumi.all([ownSecrets, gatekeeperToken, twitchClientSecret]).apply(([secrets, token, twitch]) => ({
    ...secrets,
    GATEKEEPER_TOKEN: token,
    TWITCH_CLIENT_SECRET: twitch
  }))
);
/** The database's PlanetScale name and branch, and a clone's restore point. */
export const database = {
  name: databaseBranch.database,
  branch: databaseBranch.name,
  restorePoint
};
/** The PostgreSQL role the application role logs in as, which the release makes a member of `studio_app`. */
export const databaseAppRole = appRole.baseUsername;
/** The owning role's `DATABASE_URL`, for `pnpm db:migrate` and making the application role a member of `studio_app`. */
export const databaseMigrationUrl = pulumi
  .all([adminRole.username, adminRole.password, adminRole.accessHostUrl, adminRole.databaseName])
  .apply(([user, password, host, database]) => {
    const url = new URL(`postgres://${host}:5432/${database}?sslmode=verify-full`);
    url.username = user;
    url.password = password;
    return pulumi.secret(url.href);
  });
