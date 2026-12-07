import { bindings, defineConfig, triggers } from 'cf/config';
import { z } from 'zod';
import { LOCAL_DATABASE_URL } from './src/db/local.ts';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };

const StackOutputsSchema = z.object({
  gatekeeper: z.object({
    workerName: z.string(),
    hyperdriveId: z.string(),
    moqRelays: z.array(z.record(z.string(), z.unknown())).min(1),
    irohRelayUrl: z.url(),
    /** Every Iroh relay behind that URL, as IROH_RELAYS reads them, and the DNS record gatekeeper moves between them. */
    irohRelays: z.array(z.record(z.string(), z.unknown())),
    irohDns: z.object({ zoneId: z.string().min(1), name: z.string().min(1) }),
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

const administrators = stack
  ? { ACCESS_TEAM_DOMAIN: bindings.text(stack.accessTeamDomain), ACCESS_AUD: bindings.text(stack.accessAud) }
  : { ADMIN_DEV_IDENTITY: bindings.text(process.env.ADMIN_DEV_IDENTITY ?? 'developer@localhost') };

export default defineConfig({
  worker: {
    name: stack?.workerName ?? 'gatekeeper',
    compatibilityDate: '2026-09-25',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint,
    triggers: [triggers.scheduled({ schedule: '* * * * *' })],
    assets: { runWorkerFirst: true, htmlHandling: 'none', notFoundHandling: 'none' },
    env: {
      ASSETS: bindings.assets(),
      MOQ_RELAYS: bindings.text(JSON.stringify(stack?.moqRelays ?? localRelays)),
      MOQ_BUDGET: bindings.text(JSON.stringify({ soft: 0.7, hard: 0.9 })),
      MOQ_SESSION_WEIGHTS: bindings.text(JSON.stringify({ publisher: 4000, viewer: 1500, monitor: 50, stats: 50 })),
      MOQ_REVALIDATE_SECONDS: bindings.text('60'),
      MOQ_SILENCE_SECONDS: bindings.text('150'),
      MOQ_RESERVATION_SECONDS: bindings.text('30'),
      MOQ_BUSY_RETRY_SECONDS: bindings.text('15'),
      IROH_RELAY_URL: bindings.text(stack?.irohRelayUrl ?? 'http://localhost:3340/'),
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
      MOQ_SIGNING_KEYS: bindings.secret(),
      IROH_RELAY_TOKEN: bindings.secret(),
      CLOUDFLARE_DNS_TOKEN: bindings.secret(),
      MOQ_RELAY_TOKEN: bindings.secret(),
      MOQ_CLUSTER_TOKEN: bindings.secret(),
      MAX_CREDENTIAL_LIFETIME_SECONDS: bindings.text('3600')
    }
  }
});
