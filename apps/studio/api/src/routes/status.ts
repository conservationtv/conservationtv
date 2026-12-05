import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { z } from 'zod';
import { organisationStatus, plannedStatus } from '../health/status.ts';
import { agentPlans } from '../plan/duties.ts';
import { loadFacts } from '../plan/load.ts';
import { plan } from '../plan/plan.ts';
import { transaction, trustedTransaction } from '../db/transaction.ts';
import { requirePrincipal } from '../middleware/principal.ts';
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
    // Which cameras are switched off: one that is feeds nothing, and nothing probes it.
    const cameras = await transaction(() => listCameras(id));
    // Each show is the streams its state places, as its object composes it.
    const shows = topology.shows.map(({ id: showId, name }) => {
      const streams = topology.placedStreams.get(showId) ?? [];
      return { id: showId, name, streams };
    });
    // Which delivery runs, who watches it and which cameras are probed is the organisation's plan (src/plan), read
    // whole by trusted code, as an agent's is.
    const { deliveries, probedCameraIds } = await trustedTransaction(
      async () => {
        const { facts } = await loadFacts(id);
        const planned = plan(facts);
        return plannedStatus(planned, agentPlans(planned, facts));
      },
      { name: 'status.plan' }
    );
    const inputs = { ...topology, shows, cameras, deliveries, probedCameraIds };
    const status = organisationStatus(inputs);
    c.header('Cache-Control', 'no-store');
    return c.json(status, 200);
  }
);
