import { join } from 'node:path';
import { converge, type Convergence, type SystemSpec } from '@conservationtv/converge';
import type { DeviceIdentity } from '@conservationtv/studio-sdk';
import { createStore } from '@conservationtv/store';
import { CameraCourier } from '../cameras/courier.ts';
import { type CameraControl, camerasController, probesController } from '../cameras/index.ts';
import type { ConservationTvConfiguration } from '../config.ts';
import { gatewayControllers, type GatewaySetup } from '../gateway/index.ts';
import type { AgentDialler } from '../iroh/dial.ts';
import { type PeerList, peersController } from '../iroh/peers.ts';
import { machineController } from '../machine/index.ts';
import { outputControllers } from '../output/index.ts';
import { REPORT_INTERVAL_MS } from '../reporting/sampler.ts';
import { type StudioSpecs, watchStudioConfiguration } from './configuration.ts';
import { specFile } from './spec-file.ts';

export interface SystemContext {
  config: ConservationTvConfiguration;
  identity: DeviceIdentity;
  gateway: GatewaySetup;
  cameras: CameraControl;
  peers: PeerList;
  dialler: AgentDialler;
}

function controllers(context: SystemContext) {
  const { config, identity } = context;
  const machine = machineController(config);
  const gateway = gatewayControllers(config, identity, context.gateway);
  const courier = new CameraCourier(identity, context.cameras, context.dialler);
  const output = outputControllers(config, identity, courier);
  return {
    machine,
    streams: gateway.streams,
    metrics: gateway.metrics,
    relayTraffic: gateway.relayTraffic,
    probes: probesController(),
    cameras: camerasController(context.cameras),
    obs: output.obs,
    channels: output.channels,
    show: output.show,
    chat: output.chat,
    peers: peersController(context.peers)
  };
}

export type AgentControllers = ReturnType<typeof controllers>;

export type AgentSystem = Convergence<AgentControllers>;
export const [withSystem, useSystem] = createStore<AgentSystem>('system');

const SPEC_FILE = 'spec.json';

const INITIAL_SPEC: SystemSpec<AgentControllers> = {
  machine: { intervalMs: REPORT_INTERVAL_MS },
  streams: { paths: [], previews: [], publishers: [], forwards: [] },
  metrics: { intervalMs: REPORT_INTERVAL_MS, paths: [] }
};

const STUDIO_KEYS = [
  'streams',
  'metrics',
  'relayTraffic',
  'probes',
  'cameras',
  'obs',
  'channels',
  'show',
  'chat',
  'peers'
] as const satisfies ReadonlyArray<keyof StudioSpecs>;

function setKey<Key extends (typeof STUDIO_KEYS)[number]>(
  draft: SystemSpec<AgentControllers>,
  specs: StudioSpecs,
  key: Key
): void {
  const spec = specs[key];
  if (spec === undefined) delete draft[key];
  else draft[key] = spec;
}

export function startSystem(context: SystemContext): Promise<AgentSystem> {
  const runtimes = controllers(context);
  const path = join(context.config.directory, SPEC_FILE);
  const file = specFile(path, runtimes);
  return converge({
    controllers: runtimes,
    restore: async () => {
      const saved = await file.restore();
      if (saved === undefined) return INITIAL_SPEC;
      return { ...saved, machine: INITIAL_SPEC.machine };
    },
    sink: spec => file.sink(spec),
    mutator: mutation =>
      watchStudioConfiguration(mutation.signal, specs =>
        mutation.update(draft => {
          for (const key of STUDIO_KEYS) setKey(draft, specs, key);
        })
      )
  });
}
