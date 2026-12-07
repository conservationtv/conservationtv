import { trustedTransaction } from '../db/transaction.ts';
import { agentPlans } from '../plan/duties.ts';
import { loadFacts } from '../plan/load.ts';
import { plan } from '../plan/plan.ts';
import { readTopology, type Transact } from '../routes/topology.ts';
import { listCameras } from '../services/cameras.ts';
import { organisationStatus, plannedStatus } from './status.ts';

// An organisation's status (src/health/status.ts), worked out from its topology as `organisations.topology.get` reads
// it: for the status route, as the caller, and for the organisation's alerts (src/alerts/watch.ts), as trusted code.

/** The organisation's status, and the topology it was worked out from. */
export async function readOrganisationStatus(id: string, transact: Transact) {
  const topology = await readTopology(id, transact);
  // Which cameras are switched off: one that is feeds nothing, and nothing probes it.
  const cameras = await transact(() => listCameras(id));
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
  return { status, topology };
}
