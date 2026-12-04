import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { z } from 'zod';
import { selectStatsGatewayIds } from '../configuration/plan/helpers.ts';
import { gatewayProvider } from '../gateways/index.ts';
import { organisationStatus } from '../health/status.ts';
import { transaction, trustedTransaction } from '../db/transaction.ts';
import { requirePrincipal } from '../middleware/principal.ts';
import { listAgents } from '../services/agents.ts';
import { listCameras } from '../services/cameras.ts';
import {
  invalidRequest,
  notFound,
  operationVersion,
  unauthenticated,
  unavailable,
  validator,
  versionMismatch
} from './openapi.ts';
import { readTopology } from './topology.ts';

/** Where a gateway's deliveries' health comes from: `agent` for a kind with no provider, whose deliveries nothing reads. */
function healthOf(gatewayId: string, kind: string) {
  try {
    return gatewayProvider(gatewayId, kind).health;
  } catch {
    return 'agent';
  }
}

const OrganisationParamsSchema = z.object({ id: z.uuid().describe('The organisation.') });
export type OrganisationParams = z.output<typeof OrganisationParamsSchema>;

// What an organisation's subjects' states add up to (src/health/status.ts), worked out from its topology as
// `organisations.topology.get` reads it: one answer to whether it is working, and what is wrong if not, for the studio
// and the CLI alike, rather than each working it out from the states.
export default new Hono().get(
  '/',
  describeRoute({
    operationId: 'organisations.status.get',
    ...operationVersion(1),
    summary: "Read an organisation's status",
    description:
      "Whether the organisation is working, and what is wrong if not. Each subject's own status is from its state (`failing` is reporting unhealthy, or gone quiet; `idle` and `off` aren't judged, since nothing asks for it or it is switched off; `unknown` has reported nothing to judge by); failures then flow along the signal's path, from a camera through its stream's deliveries, and from an output's agent through its programme to its forwards, previews, recorders and channels, so what a failing subject feeds is `affected` (`causedBy` what) rather than a problem of its own. A subject nothing is set to report about (an output with no agent's parts, a delivery no agent delivers, a camera no agent probes, a camera that is switched off and its streams' deliveries, a forward that is switched off) is `off`, whatever was last said of it, and says why. `streams`, `shows` (the sources and deliveries of the streams each places), `outputs` and `channels` sum their parts up, each in a sentence, and `status` and `summary` the whole. `problems` are only the root causes: each subject failing or degraded itself, why (`reasons`, its state's findings in words), and what that affects.",
    responses: {
      200: { description: 'The status' },
      400: invalidRequest,
      401: unauthenticated,
      404: notFound,
      412: versionMismatch,
      503: unavailable
    }
  }),
  requirePrincipal,
  validator('param', OrganisationParamsSchema),
  async c => {
    const { id } = c.req.valid('param');
    const topology = await readTopology(id);
    // Which agent is set to report about what, and which cameras are switched off: a subject nothing is set to report
    // about isn't failing for being quiet.
    const { agents, cameras } = await transaction(async () => {
      const agents = await listAgents(id, {});
      const cameras = await listCameras(id);
      return { agents, cameras };
    });
    // Each show is the streams its state places, as its object composes it.
    const shows = topology.shows.map(({ id: showId, name }) => {
      const streams = topology.placedStreams.get(showId) ?? [];
      return { id: showId, name, streams };
    });
    // Every exposure on a relay that publishes stats has an agent covering it (src/configuration/plan/helpers.ts):
    // read by trusted code, since which of the organisation's own relays do is in their credentials.
    const statsGatewayIds = await trustedTransaction(() => selectStatsGatewayIds(id), {
      name: 'status.stats_gateways'
    });
    // A delivery at a gateway whose provider can say nothing of its health is unknown, not off (src/gateways/provider.ts).
    const unknownHealthGatewayIds = topology.gateways
      .filter(gateway => healthOf(gateway.id, gateway.kind) === 'unknown')
      .map(gateway => gateway.id);
    const inputs = { ...topology, shows, agents, cameras, statsGatewayIds, unknownHealthGatewayIds };
    const status = organisationStatus(inputs);
    c.header('Cache-Control', 'no-store');
    return c.json(status, 200);
  }
);
