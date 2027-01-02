import { createPrivateKey } from 'node:crypto';
import * as cloudflare from '@pulumi/cloudflare';
import * as planetscale from '@pulumi/planetscale';
import * as pulumi from '@pulumi/pulumi';
import * as random from '@pulumi/random';
import * as tls from '@pulumi/tls';
import {
  ANYWHERE,
  AcmeAccount,
  AcmeCertificate,
  CloudflareTunnel,
  Fleet,
  NetdataAgent,
  OvhVpsMachine,
  renderSshConfig,
  type MachineCloudInit
} from '@moq-ha/vps-fleet';
import { MoqRelayCluster } from '@moq-ha/vps-fleet/moq';
import { IrohRelayCluster } from '@moq-ha/vps-fleet/iroh';
import { GatekeeperConsumer } from './consumers.js';

const config = new pulumi.Config();
const stack = pulumi.getStack();
const domain = config.require('domain');
const zoneId = config.require('zoneId');
const gatekeeperDomain = config.require('gatekeeperDomain');
const gatekeeperUrl = `https://${gatekeeperDomain}`;
// Account-wide names: prod keeps the bare `gatekeeper`, other stacks (staging) are suffixed with their name.
const gatekeeperName = stack === 'prod' ? 'gatekeeper' : `gatekeeper-${stack}`;
const accountId = cloudflare.getZoneOutput({ zoneId }).account.id;
// Relays are named by service and site: <service>.<site>.nodes.<domain>.

/**
 * A relay site: the OVH VPS it runs on, where it is (gatekeeper places each credential on the nearest relay with
 * room), and the load its MoQ relay carries safely, in kbit/s, whose fractions are its budgets.
 */
interface RelaySite {
  site: string;
  /** The VPS's OVH service name, `vps-1a2b3c4d.vps.ovh.net`. The stack reinstalls it when it first takes it over. */
  vps: string;
  /** OVH's datacentre for the VPS, such as `UK`. */
  region: string;
  latitude: number;
  longitude: number;
  capacityKbps: number;
}

// Each stack lists its own machines. A site's capacity is its VPS's port speed, which OVH does not meter: gatekeeper's
// soft budget is 70% of it and its hard budget 90%, of what the relay receives and sends together.
const relaySites = config.requireObject<RelaySite[]>('relaySites');
if (relaySites.length === 0) throw new Error('relaySites must list at least one site');
for (const entry of relaySites) {
  if (!/^[a-z0-9]{1,16}$/.test(entry.site)) throw new Error(`Relay site ${entry.site} is not a short lowercase label`);
  if (!Number.isInteger(entry.capacityKbps) || entry.capacityKbps < 1) {
    throw new Error(`Relay site ${entry.site}'s capacityKbps must be a positive integer`);
  }
}
if (new Set(relaySites.map(entry => entry.site)).size !== relaySites.length) {
  throw new Error('relaySites repeats a site');
}
const moqHostnameOf = (entry: RelaySite) => `moq.${entry.site}.nodes.${domain}`;
// Every site runs a MoQ relay, and an Iroh relay beside it: MoQ has port 443 there, so Iroh serves HTTPS on 8443.
// Iroh relays are independent, and every endpoint finds every other through the one it is on, so every endpoint is
// given the same URL, at a name of no site, `iroh.nodes.<domain>`, which resolves to the relay in use: the first
// site's, until gatekeeper finds it does not answer and moves the name to another (gatekeeper's README, Iroh relays).
const irohHostnameOf = (entry: RelaySite) => `iroh.${entry.site}.nodes.${domain}`;
const irohSharedHostname = `iroh.nodes.${domain}`;
const irohHttpsPort = 8443;

// SSH is key-only on a non-standard port, so it is open to wherever Pulumi runs (CI included).
const fleet = new Fleet('fleet', {
  namePrefix: 'controlplane',
  environment: stack,
  ssh: { port: 2222, allowedCidrs: [...ANYWHERE] }
});
// Both relays speak QUIC and ask for 8 MiB socket buffers; Ubuntu's default ceiling is 208 KiB.
const quicHost: MachineCloudInit = {
  files: [
    {
      path: '/etc/sysctl.d/60-quic-udp-buffers.conf',
      content: 'net.core.rmem_max = 8388608\nnet.core.wmem_max = 8388608\n'
    }
  ],
  commands: ['sysctl --system']
};
// Each site's machine is named `moq-<site>`: the node name its MoQ relay gives on gatekeeper's callbacks.
const relayMachines = relaySites.map(
  entry =>
    new OvhVpsMachine(`moq-${entry.site}`, {
      fleet,
      serviceName: entry.vps,
      region: entry.region,
      hostname: moqHostnameOf(entry),
      cloudInit: quicHost
    })
);

const acme = new AcmeAccount('acme', {
  serverUrl: 'https://acme-v02.api.letsencrypt.org/directory',
  email: config.require('acmeEmail'),
  dnsChallenge: { provider: 'cloudflare' }
});
const moqCertificate = new AcmeCertificate('moq-relay-tls', { account: acme, names: relaySites.map(moqHostnameOf) });
const irohCertificate = new AcmeCertificate('iroh-relay-tls', {
  account: acme,
  names: [...relaySites.map(irohHostnameOf), irohSharedHostname]
});

const moqRelayToken = new random.RandomBytes('moq-relay-token', { length: 32 });
const irohToken = new random.RandomBytes('iroh-token', { length: 32 });
// The environment's consumers, by namespace: each holds its own token to exchange grants for this stack's relays, and
// gatekeeper places its MoQ roots beneath its namespace so consumers sharing the relays never meet. The consumer named
// after the stack is the stack's own studio; staging also has `local` (developers' machines) and `preview`. Each value is
// the token's generation: to rotate one, increment it, release, and hand the new value to its holders; there is no
// overlap.
const consumerGenerations = config.requireObject<Record<string, number>>('consumers');
for (const [namespace, generation] of Object.entries(consumerGenerations)) {
  if (!/^[a-z0-9-]{1,32}$/.test(namespace)) {
    throw new Error(`Consumer namespace ${namespace} is not one lowercase segment`);
  }
  if (!Number.isInteger(generation) || generation < 1) {
    throw new Error(`Consumer ${namespace}'s generation must be a positive integer`);
  }
}
const consumerTokens = Object.fromEntries(
  Object.entries(consumerGenerations).map(([namespace, generation]) => [
    namespace,
    new random.RandomBytes(
      `consumer-token-${namespace}`,
      { length: 32, keepers: { generation: String(generation) } },
      // The stack's own consumer keeps the token the single-consumer stack generated.
      { aliases: namespace === stack ? [{ name: 'consumer-token' }] : [] }
    ).hex
  ])
);

// /admin (the admin UI and API) is behind Cloudflare Access: any member of this Cloudflare account signs in with
// their Cloudflare account, and the stack's own automation (Pulumi setting consumers, CI, the CLI) presents a service
// token. Gatekeeper verifies the Access JWT itself against the team's keys and this application's audience. Nothing
// here is stack config: the team is the account's Zero Trust organisation, and who gets in is who is in the account.
const account = (await cloudflare.getZone({ zoneId })).account.id;
const accessTeamDomain = `https://${(await cloudflare.getZeroTrustOrganization({ accountId: account })).authDomain}`;
// Signing in with a Cloudflare account is an identity provider of the Zero Trust organisation, which every stack in
// the account shares: the first stack to find none makes it, and every run after finds it. It is kept when a stack
// stops declaring it (which is every run after the one that made it) or is destroyed, since other stacks use it.
const identityProviders = await cloudflare.getZeroTrustAccessIdentityProviders({ accountId: account });
const cloudflareSignIn =
  identityProviders.results.find(provider => provider.type === 'cloudflare')?.id ??
  new cloudflare.ZeroTrustAccessIdentityProvider(
    'cloudflare-sign-in',
    { accountId, name: 'Cloudflare', type: 'cloudflare', config: {} },
    { retainOnDelete: true }
  ).id;
const adminServiceToken = new cloudflare.ZeroTrustAccessServiceToken('gatekeeper-admin', {
  accountId,
  name: `${gatekeeperName} admin automation`,
  duration: '8760h'
});
const adminPeople = new cloudflare.ZeroTrustAccessPolicy('gatekeeper-admin-people', {
  accountId,
  name: `${gatekeeperName} administrators`,
  decision: 'allow',
  // With no account named, members of the account the policy is in.
  includes: [{ cloudflareAccountMember: {} }]
});
const adminAutomation = new cloudflare.ZeroTrustAccessPolicy('gatekeeper-admin-automation', {
  accountId,
  name: `${gatekeeperName} admin automation`,
  decision: 'non_identity',
  includes: [{ serviceToken: { tokenId: adminServiceToken.id } }]
});
const adminApplication = new cloudflare.ZeroTrustAccessApplication('gatekeeper-admin', {
  accountId,
  name: `${gatekeeperName} admin`,
  type: 'self_hosted',
  domain: `${gatekeeperDomain}/admin`,
  sessionDuration: '12h',
  appLauncherVisible: false,
  // Only the Cloudflare sign-in, so nobody is offered a one-time PIN that no policy would admit.
  allowedIdps: [cloudflareSignIn],
  autoRedirectToIdentity: true,
  policies: [
    { id: adminPeople.id, precedence: 1 },
    { id: adminAutomation.id, precedence: 2 }
  ]
});

// A full mesh, served by gatekeeper's peer list: each relay dials every relay after it in name order, so each pair is
// connected once and a broadcast crosses to another relay once, however many viewers it has there. Each link presents
// a token gatekeeper signed for it alone, so adding a relay changes the lists, never another relay's files.
const moq = new MoqRelayCluster('moq-relay', {
  relays: relaySites.map((entry, index) => ({
    machine: relayMachines[index]!,
    hostname: moqHostnameOf(entry),
    // Each relay's own stateless-reset key, kept across its generations so the one taking over can reset the sessions
    // of one that died mid-drain.
    resetSecret: new random.RandomBytes(`moq-relay-reset-${entry.site}`, { length: 32 }).hex
  })),
  tls: moqCertificate,
  dns: { provider: 'cloudflare', zoneId },
  auth: { origin: gatekeeperUrl, token: moqRelayToken.hex },
  // One relay at a time, each handed to its next generation and health-gated, so a release that breaks a relay stops
  // before it reaches the next.
  rollout: 'serial'
});
const iroh = new IrohRelayCluster('iroh-relay', {
  relays: relaySites.map((entry, index) => ({ machine: relayMachines[index]!, hostname: irohHostnameOf(entry) })),
  tls: irohCertificate,
  dns: { provider: 'cloudflare', zoneId },
  ports: { https: irohHttpsPort },
  admission: { url: new URL('/relays/iroh/admission', gatekeeperUrl).href, token: irohToken.hex }
});

// The Iroh relays' shared name, made pointing at the first site's relay and then left to gatekeeper, which rewrites
// it when that relay stops answering: a release never moves it back.
new cloudflare.DnsRecord(
  'iroh-relay-shared',
  {
    zoneId,
    name: irohSharedHostname,
    type: 'A',
    content: relayMachines[0]!.address,
    proxied: false,
    ttl: 60,
    comment: 'The Iroh relay in use: moved by gatekeeper'
  },
  { ignoreChanges: ['content'] }
);
/** Cloudflare's permission group for editing a zone's DNS records (`DNS Write`): the same in every account. */
const DNS_WRITE_PERMISSION = '4755a26eedb94da69e1066d98aa820be';
// The token gatekeeper moves that name with: it may edit this zone's DNS records, and nothing else. Making it needs
// this stack's own Cloudflare token to hold `User: API Tokens: Edit`.
const irohDnsToken = new cloudflare.ApiToken('gatekeeper-iroh-dns', {
  name: `${gatekeeperName}: move the Iroh relay name`,
  policies: [
    {
      effect: 'allow',
      permissionGroups: [{ id: DNS_WRITE_PERMISSION }],
      resources: JSON.stringify({ [`com.cloudflare.api.account.zone.${zoneId}`]: '*' })
    }
  ]
});

// Gatekeeper's Worker and the resources its versions bind. Versions are uploaded from gatekeeper's build; this stack
// routes traffic to the one tagged `gatekeeperVersion` once that is set.
const gatekeeperWorker = new cloudflare.Worker('gatekeeper', {
  accountId,
  name: gatekeeperName,
  observability: { enabled: true },
  subdomain: { enabled: false }
});
// Gatekeeper's PlanetScale Postgres database, in London, where the Worker runs beside it. Creating its main branch creates the
// database. PS-5, the default, runs as HA (a primary and two replicas): the provider cannot choose single-node.
const planetscaleOrganization = config.require('planetscaleOrganization');
const gatekeeperDatabase = new planetscale.PostgresBranch(
  'gatekeeper-database',
  {
    organization: planetscaleOrganization,
    database: gatekeeperName,
    name: 'main',
    // The Worker runs beside it: `placement` in ../gatekeeper/cloudflare.config.ts must name the same region.
    region: 'aws-eu-west-2',
    clusterSize: config.get('databaseClusterSize') ?? 'PS_5_AWS_X86',
    deletionProtected: true
  },
  { protect: true }
);
const databaseRole = (name: string, inheritedRoles: string[]) =>
  new planetscale.PostgresBranchRole(`gatekeeper-database-${name}`, {
    organization: planetscaleOrganization,
    database: gatekeeperDatabase.database,
    branch: gatekeeperDatabase.name,
    name,
    inheritedRoles
  });
// The Worker reads and writes; migrations run as a separate role that can change the schema.
const gatekeeperAppRole = databaseRole('gatekeeper', ['pg_read_all_data', 'pg_write_all_data']);
const gatekeeperMigrationRole = databaseRole('gatekeeper_migrate', ['postgres']);

// Query caching is disabled: lease and revocation reads must be fresh. The pool is capped well beneath what the
// database allows clients (PS-5: 25 connections, 3 kept for superusers and 5 held by PlanetScale's own roles): left at
// Hyperdrive's default of 60 it takes every slot, and the migration role is refused one.
const gatekeeperHyperdrive = new cloudflare.HyperdriveConfig('gatekeeper', {
  accountId,
  name: gatekeeperName,
  origin: {
    scheme: 'postgres',
    host: gatekeeperAppRole.accessHostUrl,
    port: 5432,
    database: gatekeeperAppRole.databaseName,
    user: gatekeeperAppRole.username,
    password: gatekeeperAppRole.password
  },
  originConnectionLimit: 10,
  caching: { disabled: true }
});

// The MoQ consumer token signing keys: an ES256 key per generation. Gatekeeper signs with the current generation's key
// and still verifies the previous generation's, so a rotation never invalidates live tokens. To rotate, increment
// moqSigningKeyGeneration and release; the previous key is dropped at the next rotation, so leave at least
// MAX_CREDENTIAL_LIFETIME_SECONDS between rotations.
const moqSigningKeyGeneration = Number(config.get('moqSigningKeyGeneration') ?? '1');
if (!Number.isInteger(moqSigningKeyGeneration) || moqSigningKeyGeneration < 1) {
  throw new Error('moqSigningKeyGeneration must be a positive integer');
}
const moqSigningKid = (generation: number) => `controlplane-moq-${generation}`;
const moqSigningKey = (generation: number) =>
  new tls.PrivateKey(`moq-signing-key-${generation}`, { algorithm: 'ECDSA', ecdsaCurve: 'P256' }).privateKeyPem.apply(
    pem => {
      const { kty, crv, x, y, d } = createPrivateKey(pem).export({ format: 'jwk' });
      return { kty, crv, alg: 'ES256', use: 'sig', kid: moqSigningKid(generation), x, y, d };
    }
  );
const moqSigningGenerations = [moqSigningKeyGeneration, moqSigningKeyGeneration - 1].filter(
  generation => generation >= 1
);
const moqSigningKeys = pulumi
  .all(moqSigningGenerations.map(moqSigningKey))
  .apply(keys => JSON.stringify({ active_kid: moqSigningKid(moqSigningKeyGeneration), keys }));

interface DeployedGatekeeper {
  versionTag?: string;
}

// The tag a version was uploaded with (`cf workers versions create --tag`), like an image tag. CI sets it for each
// release; otherwise this keeps the version deployed now, read from the stack's last outputs, so a plain `pulumi up`
// never rolls gatekeeper back or removes its deployment. Unset before the first upload, which needs the Worker and the
// bindings above to exist.
const previousOutputs = new pulumi.StackReference(`${pulumi.getOrganization()}/${pulumi.getProject()}/${stack}`);
// SAFETY: `gatekeeper` is this stack's own output, exported below with this shape (or absent before the first update).
const deployed = (await previousOutputs.getOutputDetails('gatekeeper')).value as DeployedGatekeeper | undefined;
const gatekeeperVersion = config.get('gatekeeperVersion') ?? deployed?.versionTag;
const gatekeeperVersionId = gatekeeperVersion
  ? cloudflare.getWorkerVersionsOutput({ accountId, workerId: gatekeeperWorker.name }).results.apply(versions => {
      // A tag can be uploaded more than once; the latest upload wins.
      const [latest] = versions
        .filter(v => v.annotations.workersTag === gatekeeperVersion)
        .sort((a, b) => b.number - a.number);
      if (!latest) throw new Error(`No gatekeeper version is tagged ${gatekeeperVersion}; upload it first`);
      return latest.id;
    })
  : undefined;
if (gatekeeperVersionId) {
  const deployment = new cloudflare.WorkersDeployment('gatekeeper', {
    accountId,
    scriptName: gatekeeperWorker.name,
    strategy: 'percentage',
    versions: [{ versionId: gatekeeperVersionId, percentage: 100 }],
    annotations: { workersMessage: `Deploy ${gatekeeperVersion}` }
  });
  // Cloudflare only attaches domains to a Worker that has a deployment.
  new cloudflare.WorkersCustomDomain(
    'gatekeeper',
    { accountId, zoneId, hostname: gatekeeperDomain, service: gatekeeperWorker.name },
    { dependsOn: deployment }
  );
  // Matches the trigger in gatekeeper's cloudflare.config.ts, which only local development applies.
  new cloudflare.WorkersCronTrigger(
    'gatekeeper',
    { accountId, scriptName: gatekeeperWorker.name, schedules: [{ cron: '* * * * *' }] },
    { dependsOn: deployment }
  );
  // Each consumer, set through the admin API once the version serving it has one (see consumers.ts).
  for (const [namespace, token] of Object.entries(consumerTokens)) {
    new GatekeeperConsumer(
      `gatekeeper-consumer-${namespace}`,
      {
        gatekeeperUrl,
        namespace,
        token,
        accessClientId: adminServiceToken.clientId,
        accessClientSecret: adminServiceToken.clientSecret
      },
      { dependsOn: [deployment, adminApplication] }
    );
  }
}

// What gatekeeper reads of each machine beside its relays' own stats: Netdata's measure of the machine (CPU, memory),
// the Iroh relay's metrics, and the MoQ relay's internal listener (`/nodes`: the links it dials). None listens to the
// internet: each machine runs a Cloudflare Tunnel, and gatekeeper binds to those three listeners on its loopback
// through it, as VPC services, and to nothing else there.
const netdata = new NetdataAgent('netdata', { machines: relayMachines });
const tunnel = new CloudflareTunnel('tunnel', { machines: relayMachines, accountId }, { dependsOn: [netdata] });
const machineServices = relayMachines.map(machine => ({
  node: machine.id,
  netdata: tunnel.httpService({ machine, service: 'netdata', port: 19999 }),
  iroh: tunnel.httpService({ machine, service: 'iroh-metrics', port: 9090 }),
  moq: tunnel.httpService({ machine, service: 'moq-internal', port: 9101 })
}));

/** Gatekeeper's build settings, read from STACK_OUTPUT_JSON. */
export const gatekeeper = {
  workerName: gatekeeperName,
  versionTag: gatekeeperVersion,
  domain: gatekeeperDomain,
  hyperdriveId: gatekeeperHyperdrive.id,
  versionId: gatekeeperVersionId,
  /** The MoQ relays gatekeeper places credentials on, as its MOQ_RELAYS reads them. */
  moqRelays: relaySites.map((entry, index) => ({
    node: relayMachines[index]!.id,
    url: `https://${moqHostnameOf(entry)}/`,
    latitude: entry.latitude,
    longitude: entry.longitude,
    capacity_kbps: entry.capacityKbps
  })),
  irohRelayUrl: `https://${irohSharedHostname}:${String(irohHttpsPort)}/`,
  /** Every Iroh relay behind that URL, as gatekeeper's IROH_RELAYS reads them: the first is in use to begin with. */
  irohRelays: relaySites.map((entry, index) => ({
    node: relayMachines[index]!.id,
    url: `https://${irohHostnameOf(entry)}:${String(irohHttpsPort)}/`,
    address: relayMachines[index]!.address
  })),
  /** The record the URL's hostname resolves by, which gatekeeper rewrites. */
  irohDns: { zoneId, name: irohSharedHostname },
  /**
   * Each machine's VPC services, by its node name: what gatekeeper binds to, to read the machine, its Iroh relay and its
   * MoQ relay's links.
   */
  machineServices,
  /** Who may use /admin: the Access team gatekeeper verifies JWTs against, and the admin application's audience. */
  accessTeamDomain,
  accessAud: adminApplication.aud
};
/** The admin API's Access service token, for the CLI (GATEKEEPER_ACCESS_CLIENT_ID and _SECRET) and CI. */
export const gatekeeperAdminServiceToken = pulumi.secret({
  clientId: adminServiceToken.clientId,
  clientSecret: adminServiceToken.clientSecret
});
/** Every gatekeeper secret binding, uploaded with each version through `--secrets-file`. */
export const gatekeeperSecrets = pulumi.secret({
  MOQ_SIGNING_KEYS: moqSigningKeys,
  MOQ_RELAY_TOKEN: moqRelayToken.hex,
  IROH_RELAY_TOKEN: irohToken.hex,
  CLOUDFLARE_DNS_TOKEN: irohDnsToken.value
});
/** Each consumer's token by namespace, which that consumer presents as GATEKEEPER_TOKEN. */
export const gatekeeperConsumerTokens = pulumi.secret(consumerTokens);
/** Gatekeeper's `DATABASE_URL` for `pnpm db:migrate`. */
export const gatekeeperMigrationUrl = pulumi
  .all([
    gatekeeperMigrationRole.username,
    gatekeeperMigrationRole.password,
    gatekeeperMigrationRole.accessHostUrl,
    gatekeeperMigrationRole.databaseName
  ])
  .apply(([user, password, host, database]) => {
    const url = new URL(`postgres://${host}:5432/${database}?sslmode=verify-full`);
    url.username = user;
    url.password = password;
    return pulumi.secret(url.href);
  });
export const moqDirectory = moq.directory;
export const irohDirectory = iroh.directory;
export const sshConfig = renderSshConfig(relayMachines, { aliasPrefix: `controlplane-${stack}` });
export const sshPrivateKey = fleet.privateKeyPem;
