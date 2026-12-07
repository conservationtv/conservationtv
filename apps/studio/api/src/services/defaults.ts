import { createGateway } from './gateways.ts';
import { createNetwork } from './networks.ts';
import { createOutput } from './outputs.ts';
import { createShow } from './shows.ts';

const SITE_GATEWAY = { name: 'On-site gateway', kind: 'mediamtx', settings: { urls: {} } };

/**
 * Add a network with its gateway on site, in the caller's transaction: a network with none can serve no camera, so
 * the two are made together.
 */
export async function createNetworkWithGateway(organisationId: string, name: string) {
  const network = await createNetwork(organisationId, { name });
  await createGateway(organisationId, { ...SITE_GATEWAY, networkId: network.id });
  return network;
}

/** A new organisation's network, with its gateway, and its Main broadcast: a show, and an output that follows it. */
export async function createOrganisationDefaults(organisationId: string) {
  await createNetworkWithGateway(organisationId, 'Main network');
  const show = await createShow(organisationId, { name: 'Main' });
  await createOutput(organisationId, { name: 'Main', control: 'show', showId: show.id });
}
