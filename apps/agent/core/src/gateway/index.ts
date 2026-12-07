import { join } from 'node:path';
import { controller } from '@conservationtv/converge';
import type { Client, DeviceIdentity } from '@conservationtv/studio-sdk';
import type { MediamtxApi } from '@conservationtv/mediamtx/api';
import { MEDIAMTX_MANIFEST } from '../binaries/mediamtx.ts';
import { MOQ_MANIFEST } from '../binaries/moq.ts';
import type { AgentConfiguration, MediamtxSettings } from '../config.ts';
import { MediamtxMetricsRuntime, MetricsSpecSchema } from './metrics/runtime.ts';
import { RelayTrafficRuntime, RelayTrafficSpecSchema } from './relay-traffic/runtime.ts';
import { EndpointRegistration } from './streams/endpoints.ts';
import { GatewayListening } from './streams/listening.ts';
import { DEFAULT_MEDIAMTX_PORTS, type MediamtxPortPins } from './streams/ports.ts';
import { MediamtxRuntime, StreamsSpecSchema } from './streams/runtime.ts';

export { gatewaySpecs, relayTrafficSpec, type GatewayLeases, type GatewaySpecs } from './configuration.ts';
export { withMediamtxClient } from './streams/control.ts';
export { MediamtxPathsSchema, type MediamtxPath, type MediamtxPaths } from './streams/paths.ts';
export {
  MediamtxPortPinsSchema,
  MediamtxPortsSchema,
  type MediamtxPortPins,
  type MediamtxPorts
} from './streams/ports.ts';

/**
 * What the gateway is decided on once, when the agent starts: the ports pinned for MediaMTX, where it listens (chosen
 * before each start of it), its control API, which follows, and the registration of its endpoints with the studio API,
 * which the agent closes on stopping.
 */
export interface GatewaySetup {
  pins: MediamtxPortPins;
  listening: GatewayListening;
  mediamtx: MediamtxApi;
  registration: EndpointRegistration;
}

export function gatewaySetup(settings: MediamtxSettings | undefined, studio: Client): GatewaySetup {
  const pins = settings?.ports ?? {};
  const listening = new GatewayListening({ ...DEFAULT_MEDIAMTX_PORTS, ...pins });
  const registration = new EndpointRegistration(studio);
  return { pins, listening, mediamtx: listening.api, registration };
}

export function gatewayControllers(config: AgentConfiguration, identity: DeviceIdentity, setup: GatewaySetup) {
  const { pins, listening, registration } = setup;
  const streams = new MediamtxRuntime({
    directory: join(config.directory, 'mediamtx'),
    binary: MEDIAMTX_MANIFEST,
    moq: MOQ_MANIFEST,
    binaryCache: config.binaryCache,
    identity,
    pins,
    listening,
    registration,
    node: config.node ?? { path: process.execPath }
  });
  const metrics = new MediamtxMetricsRuntime(config, () => listening.reach.metrics);
  const relayTraffic = new RelayTrafficRuntime();
  return {
    streams: controller({
      spec: StreamsSpecSchema,
      status: streams.status$,
      execute: (spec, signal) => streams.execute(spec, signal),
      finalize: () => streams.finalize(),
      dispose: () => streams.dispose()
    }),
    metrics: controller({
      spec: MetricsSpecSchema,
      status: metrics.status$,
      execute: spec => metrics.apply(spec),
      finalize: () => metrics.teardown(),
      dispose: () => metrics.dispose()
    }),
    relayTraffic: controller({
      spec: RelayTrafficSpecSchema,
      status: relayTraffic.status$,
      execute: spec => relayTraffic.apply(spec),
      finalize: () => relayTraffic.teardown(),
      dispose: () => relayTraffic.dispose()
    })
  };
}
