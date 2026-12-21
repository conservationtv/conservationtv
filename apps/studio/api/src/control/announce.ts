import { useEnvironment } from '../env/env.ts';
import type { Changed } from './objects.ts';

// Telling an organisation's controller that something changed (src/control/host.ts), from wherever it did: after any
// audited configuration change (src/audit/audit.ts), and after the changes agents make themselves that the plan reads
// (the addresses a device is reached at, the endpoints a gateway serves). The controller tells the agents the change
// concerns to ask for their configuration, which they otherwise do only every few minutes.

/**
 * Tell the organisation's controller that its configuration changed, in the background, once whatever changed it has
 * committed: `changed` says when it concerns only some agents. A failure is logged: agents ask again in a few minutes
 * whether or not they are told.
 */
export function announce(organisationId: string, changed?: Changed) {
  const environment = useEnvironment();
  environment.background(announced(organisationId, changed));
}

async function announced(organisationId: string, changed: Changed | undefined) {
  const environment = useEnvironment();
  const controller = environment.controllers.get(organisationId);
  try {
    await controller.announce(changed);
  } catch (error) {
    console.warn(JSON.stringify({ event: 'announce_failed', organisationId, cause: String(error) }));
  }
}
