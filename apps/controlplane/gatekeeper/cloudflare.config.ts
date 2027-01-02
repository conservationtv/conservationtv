import { bindings, defineConfig, triggers } from 'cf/config';
import { z } from 'zod';
import { LOCAL_DATABASE_URL } from './src/db/local.ts';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };

// The Worker name and bindings for uploaded versions come from the controlplane Pulumi stack: set STACK_OUTPUT_JSON to
// its `pulumi stack output --json` when uploading. Local development uses the docker-compose database and relays. The custom domain
// and cron trigger are applied by that stack; `triggers` here only drives local development.
const StackOutputsSchema = z.object({
  gatekeeper: z.object({
    workerName: z.string(),
    hyperdriveId: z.string(),
    /** The MoQ relays gatekeeper places on, as MOQ_RELAYS (src/env/config.ts) reads them. */
    moqRelays: z.array(z.record(z.string(), z.unknown())).min(1),
    irohRelayUrl: z.url(),
    /** Every Iroh relay behind that URL, as IROH_RELAYS reads them, and the DNS record gatekeeper moves between them. */
    irohRelays: z.array(z.record(z.string(), z.unknown())),
    irohDns: z.object({ zoneId: z.string().min(1), name: z.string().min(1) }),
    /** Each machine's VPC services, by node name: its Netdata, its Iroh relay's metrics and its MoQ relay's internal listener. */
    machineServices: z.array(
      z.object({ node: z.string().min(1), netdata: z.string().min(1), iroh: z.string().min(1), moq: z.string().min(1) })
    ),
    /** The Access team and the admin application's audience, which admit administrators to /admin. */
    accessTeamDomain: z.url(),
    accessAud: z.string().min(1)
  })
});
type StackOutputs = z.output<typeof StackOutputsSchema>;
const placeholderHyperdriveId = '00000000000000000000000000000000';
const stack: StackOutputs['gatekeeper'] | undefined = process.env.STACK_OUTPUT_JSON
  ? StackOutputsSchema.parse(JSON.parse(process.env.STACK_OUTPUT_JSON)).gatekeeper
  : undefined;

/** docker-compose's one relay, whose QUIC listener is :4433, which names itself `local` on callbacks. */
const localRelays = [
  { node: 'local', url: 'https://localhost:4433/', latitude: 51.5, longitude: -0.12, capacity_kbps: 100_000 }
];

/**
 * Who a stack's administrators are: Cloudflare Access, which gatekeeper verifies. Local development (no stack) acts as
 * a fixed developer instead, and never has Access: the configuration refuses both.
 */
const administrators = stack
  ? { ACCESS_TEAM_DOMAIN: bindings.text(stack.accessTeamDomain), ACCESS_AUD: bindings.text(stack.accessAud) }
  : { ADMIN_DEV_IDENTITY: bindings.text(process.env.ADMIN_DEV_IDENTITY ?? 'developer@localhost') };

/**
 * Each machine's private listeners, bound as VPC services: `VPC_NETDATA_<n>`, `VPC_IROH_<n>` and `VPC_MOQ_<n>`, in the stack's order,
 * with `MACHINE_SERVICES` saying which machine each is. None locally, where no machine has a tunnel.
 */
const machines = (stack?.machineServices ?? []).map((machine, index) => ({
  node: machine.node,
  netdata: { name: `VPC_NETDATA_${String(index)}`, serviceId: machine.netdata },
  iroh: { name: `VPC_IROH_${String(index)}`, serviceId: machine.iroh },
  moq: { name: `VPC_MOQ_${String(index)}`, serviceId: machine.moq }
}));
const machineBindings = Object.fromEntries(
  machines.flatMap(machine =>
    [machine.netdata, machine.iroh, machine.moq].map(service => [
      service.name,
      bindings.vpcService({ id: service.serviceId })
    ])
  )
);
const machineServices = machines.map(machine => ({
  node: machine.node,
  netdata: machine.netdata.name,
  iroh: machine.iroh.name,
  moq: machine.moq.name
}));

export default defineConfig({
  worker: {
    /** Each stack's own Worker: `gatekeeper` for prod, `gatekeeper-<stack>` otherwise. */
    name: stack?.workerName ?? 'gatekeeper',
    compatibilityDate: '2026-09-25',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint,
    // Beside the database, whose region ../infrastructure/index.ts sets: an admission makes up to a dozen round trips to
    // it, one after another. The two regions must agree. Scheduled runs are never placed.
    placement: { region: 'aws:eu-west-2' },
    // Every minute: sessions that stopped revalidating are closed as lost and their relays marked silent.
    triggers: [triggers.scheduled({ schedule: '* * * * *' })],
    // The admin UI (apps/controlplane/admin, built into .admin/, see vite.config.ts) beneath /admin/. Every request goes
    // to the Worker first, which serves the UI only to administrators.
    assets: { runWorkerFirst: true, htmlHandling: 'none', notFoundHandling: 'none' },
    env: {
      /** The admin UI: /admin/index.html and its assets beneath /admin/. */
      ASSETS: bindings.assets(),
      MOQ_RELAYS: bindings.text(JSON.stringify(stack?.moqRelays ?? localRelays)),
      MOQ_BUDGET: bindings.text(JSON.stringify({ soft: 0.7, hard: 0.9 })),
      /** CPU and memory limits beside the budgets: a machine above `soft` is passed over, above `hard` takes nothing. */
      MOQ_RESOURCE_LIMITS: bindings.text(
        JSON.stringify({ cpu: { soft: 0.7, hard: 0.9 }, memory: { soft: 0.8, hard: 0.9 } })
      ),
      MACHINE_SERVICES: bindings.text(JSON.stringify(machineServices)),
      /** Relays' internal listeners reached without a binding: none, for a stack or locally, but in tests. */
      MOQ_INTERNAL_URLS: bindings.text('[]'),
      ...machineBindings,
      MOQ_SESSION_WEIGHTS: bindings.text(JSON.stringify({ publisher: 4000, viewer: 1500, monitor: 50, stats: 50 })),
      MOQ_REVALIDATE_SECONDS: bindings.text('60'),
      MOQ_SILENCE_SECONDS: bindings.text('150'),
      MOQ_RESERVATION_SECONDS: bindings.text('30'),
      MOQ_BUSY_RETRY_SECONDS: bindings.text('15'),
      /** The Iroh relay leases admit endpoints to: docker-compose's, in plain HTTP dev mode, locally. */
      IROH_RELAY_URL: bindings.text(stack?.irohRelayUrl ?? 'http://localhost:3340/'),
      /** Every relay behind that URL, and the DNS record moved between them: none locally, where there is one relay. */
      IROH_RELAYS: bindings.text(JSON.stringify(stack?.irohRelays ?? [])),
      IROH_DNS_ZONE_ID: bindings.text(stack?.irohDns.zoneId ?? ''),
      IROH_DNS_NAME: bindings.text(stack?.irohDns.name ?? ''),
      /** Endpoint IDs never admitted to the Iroh relay, as a JSON array; replaceable through .dev.vars. */
      DENIED_IROH_ENDPOINTS: bindings.text('[]'),
      ...administrators,
      HYPERDRIVE: bindings.hyperdrive({
        id: stack?.hyperdriveId ?? placeholderHyperdriveId,
        dev: { connectionString: LOCAL_DATABASE_URL }
      }),
      /** The control plane's MoQ signing key set; see .dev.vars.example. */
      MOQ_SIGNING_KEYS: bindings.secret(),
      /** Shared with the Iroh relay's `access.http.bearer_token`. */
      IROH_RELAY_TOKEN: bindings.secret(),
      /** May edit the zone's DNS records, to move the Iroh relays' shared name; unset locally. */
      CLOUDFLARE_DNS_TOKEN: bindings.secret(),
      /** Shared with the MoQ relays' auth URL, which they present as HTTP Basic credentials. */
      MOQ_RELAY_TOKEN: bindings.secret(),
      /** The environment-specific ceiling on issued credential lifetimes, in seconds. */
      MAX_CREDENTIAL_LIFETIME_SECONDS: bindings.text('3600')
    }
  }
});
