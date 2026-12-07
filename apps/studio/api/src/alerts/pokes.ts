import { useEnvironment } from '../env/env.ts';

// Telling an organisation's health object to check its alerts soon (src/health/organisation-host.ts): a poke carries
// nothing, and a missed or repeated one is harmless. It runs in the environment's background, so it never fails or
// slows whatever made it: a failure is logged. A destination added, changed or switched on pokes it
// (src/routes/alerts.ts), since it may be the first thing there is to tell, or be owed incidents that are open already;
// the object checks by itself whenever a subject changes, goes quiet or comes back.

/** Have the organisation's alerts checked soon, in the background. */
export function pokeOrganisationAlerts(organisationId: string): void {
  const environment = useEnvironment();
  environment.background(checkSoon(organisationId));
}

/** Tell the organisation's object to check soon; a failure is logged. */
async function checkSoon(organisationId: string): Promise<void> {
  const environment = useEnvironment();
  const organisation = environment.health.organisation(organisationId);
  try {
    await organisation.checkAlerts();
  } catch (error) {
    console.warn(JSON.stringify({ event: 'alerts_poke_failed', organisationId, cause: String(error) }));
  }
}
