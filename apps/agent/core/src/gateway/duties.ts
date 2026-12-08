import { placeOf, ServeDutiesRule } from '@conservationtv/duties';
import { deviceSubject } from '@conservationtv/reports';
import type { Client } from '@conservationtv/studio-sdk';
import type { AgentPublisher, NegotiatingConfiguration } from '../studio.ts';

// The one place the agent turns the plan's words into what it runs.
//
// From version 6 the studio API tells the agent its duties (`gateway.duties`): hold this delivery at the gateway it
// runs, or send that one to a gateway someone else runs, from a camera, a publisher or another delivery it has. It
// names nothing the agent runs. What a gateway serves to do them is one rule shared with the studio API
// (`agent.serve`, @conservationtv/duties): a place for each delivery it has, and a sending for each it sends on.
//
// Here those become what the agent's gateway works from, which happens to be MediaMTX: a place is a path, a sending
// is a publisher reading one, a camera to probe is reported about its device's subject, and a preview held for an
// output has a path of its own. Everything after this (gateway/configuration.ts) is as it was for the versions that
// named paths and publishers themselves.

/** The configuration as version 6 of `deviceConfiguration.get` returns it: what the plan has the agent do. */
export type DutiesConfiguration = Exclude<Awaited<ReturnType<Client['deviceConfiguration']['get']['v6']>>, Error>;

/** The `gateway` section as version 6 gives it. */
type GatewayDuties = NonNullable<DutiesConfiguration['gateway']>;

/** The `mediamtx` section as version 5 gives it. */
type NegotiatingMediamtx = NonNullable<NegotiatingConfiguration['mediamtx']>;

/** The `mediamtx` section the duties are run as: version 5's, with publishers as the agent works from them. */
export interface ServedGateway extends Omit<NegotiatingMediamtx, 'publishers'> {
  publishers: AgentPublisher[];
}

/** What the gateway runs to do its duties: a path for each place, and a publisher for each sending. */
export function servedGateway(gateway: GatewayDuties): ServedGateway {
  const { gatewayId, organisationId, auth, tls, duties, cameraIds, previewIds } = gateway;
  const admissions = new Map(duties.map(duty => [duty.deliveryId, duty.admission]));
  // An API from before duties named their sizes names none.
  const sized = new Map(duties.map(duty => [duty.deliveryId, duty.sizes ?? []]));
  const { places, sendings } = ServeDutiesRule({ duties });

  const paths = places.map(({ name, deliveryId, source }): NegotiatingMediamtx['paths'][number] => {
    // A place is a path: pulled from a camera, read from another path, or pushed to, admitted by its stream's key.
    if (source.kind === 'camera') return { name, exposureId: deliveryId, source: { cameraId: source.cameraId } };
    if (source.kind === 'place') return { name, exposureId: deliveryId, source: { path: source.name } };
    const keySha256 = admissions.get(deliveryId)?.keySha256 ?? null;
    return { name, exposureId: deliveryId, source: { push: { keySha256 } } };
  });
  const publishers = sendings.map(({ deliveryId, streamId, gatewayId: to, reads }): AgentPublisher => ({
    exposureId: deliveryId,
    gatewayId: to,
    connect: { id: organisationId, streamId, exposureId: deliveryId, action: 'publish' },
    path: reads,
    credentials: admissions.get(deliveryId)?.revision ?? 'none',
    sizes: sized.get(deliveryId) ?? []
  }));
  const probes = cameraIds.map(cameraId => ({ subjectId: deviceSubject(cameraId), cameraId }));
  const previews = previewIds.map(previewId => ({ name: placeOf(previewId), previewId }));
  return { gatewayId, auth, ...(tls !== undefined && { tls }), paths, publishers, probes, previews };
}
