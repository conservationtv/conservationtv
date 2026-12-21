import { createGateway } from './gateways.ts';
import { createNetwork } from './networks.ts';
import { createOutput, createOutputPreview } from './outputs.ts';
import { createShow } from './shows.ts';

// What an organisation starts with, so its first camera is on air without anyone setting up what almost every
// organisation has one of: a network, with the gateway its agent serves streams from there; and a broadcast, which is
// a show and the output that follows it. All are ordinary rows, renamed or removed like any other. More networks, and
// more shows and outputs, are for the few organisations that need them.

/** What a network's gateway on site is made as: the kind an agent runs, with its servers where the agent says. */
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

/**
 * A new organisation's network, with its gateway, and its Main broadcast: a show, and an output that follows it, drawn
 * by vignette's native runtime rather than OBS, so the agent it is given needs nothing else installed, and previewed
 * at conservation.tv, so the programme can be watched in the studio as soon as it goes out.
 */
export async function createOrganisationDefaults(organisationId: string) {
  await createNetworkWithGateway(organisationId, 'Main network');
  const show = await createShow(organisationId, { name: 'Main' });
  const output = await createOutput(organisationId, {
    name: 'Main',
    control: 'show',
    showId: show.id,
    renderer: 'native'
  });
  await createOutputPreview(organisationId, output.id, 'conservationtv');
}
