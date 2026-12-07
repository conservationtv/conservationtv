import { join } from 'node:path';
import { controller } from '@conservationtv/converge';
import type { DeviceIdentity } from '@conservationtv/studio-sdk';
import { MEDIAMTX_MANIFEST } from '../binaries/mediamtx.ts';
import { MOQ_MANIFEST } from '../binaries/moq.ts';
import { OBS_MANIFEST } from '../binaries/obs.ts';
import type { CameraCourier } from '../cameras/courier.ts';
import type { AgentConfiguration } from '../config.ts';
import { useStudio } from '../studio.ts';
import { ChannelStatsRuntime, ChannelsSpecSchema } from './channels/runtime.ts';
import { ChatRuntime, ChatSpecSchema } from './chat/runtime.ts';
import { DEFAULT_PROGRAM_PORTS } from './obs/program.ts';
import { ObsRuntime, ObsSpecSchema } from './obs/runtime.ts';
import { ShowRuntime, ShowSpecSchema } from './show/runtime.ts';

import { useRelayReach } from '../relays.ts';

export { outputSpecs, type OutputLeases, type OutputSpecs } from './configuration.ts';
export { ChatSpecSchema, type ChatSpec, type ChatStatus } from './chat/runtime.ts';

/** The port obs-websocket serves on unless the agent's configuration says otherwise: OBS's own. */
export const DEFAULT_OBS_WEBSOCKET_PORT = 4455;

export function outputControllers(config: AgentConfiguration, identity: DeviceIdentity, courier: CameraCourier) {
  const studio = useStudio();
  const reach = useRelayReach();
  const obs = new ObsRuntime({
    directory: join(config.directory, 'obs'),
    binary: OBS_MANIFEST,
    moq: MOQ_MANIFEST,
    mediamtx: MEDIAMTX_MANIFEST,
    binaryCache: config.binaryCache,
    programPorts: DEFAULT_PROGRAM_PORTS,
    websocketPort: config.obsWebsocketPort ?? DEFAULT_OBS_WEBSOCKET_PORT,
    node: config.node ?? { path: process.execPath },
    studio,
    reach
  });
  const show = new ShowRuntime(obs, identity);
  const channels = new ChannelStatsRuntime();
  const chat = new ChatRuntime(courier);
  return {
    obs: controller({
      spec: ObsSpecSchema,
      status: obs.status$,
      execute: (spec, signal) => obs.execute(spec, signal),
      finalize: () => obs.finalize(),
      dispose: () => obs.dispose()
    }),
    channels: controller({
      spec: ChannelsSpecSchema,
      status: channels.status$,
      execute: spec => channels.apply(spec),
      finalize: () => channels.teardown(),
      dispose: () => channels.dispose()
    }),
    show: controller({
      spec: ShowSpecSchema,
      status: show.status$,
      execute: spec => show.execute(spec),
      finalize: () => show.finalize(),
      dispose: () => show.dispose()
    }),
    chat: controller({
      spec: ChatSpecSchema,
      status: chat.status$,
      execute: spec => chat.apply(spec),
      finalize: () => chat.teardown(),
      dispose: () => chat.dispose()
    })
  };
}
