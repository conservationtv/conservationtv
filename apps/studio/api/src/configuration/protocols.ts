import type { Protocol } from '@conservationtv/protocols';
import type {
  ExposurePublisher,
  MoqDeviceConfiguration,
  PlannedDeviceConfiguration,
  SignedObsPreview
} from './plan/index.ts';

// The configuration as versions of `deviceConfiguration.get` before 5 are told it: each publisher and preview by the
// protocol it is published by, which agents built from those releases publish by as they are told. Their agents
// publish exposures by MoQ alone, and previews by MoQ or by pushing RTMP: a hop they could not publish is left out,
// never handed to them to fail on, and so is a preview at a gateway that takes neither.
//
// From version 5 the agent says what it can send instead, and the gateway's provider settles on one
// (src/gateways/provider.ts), so this is where those older agents' capabilities live, and nowhere else.

/** How agents from before version 5 publish an exposure. */
const LEGACY_PUBLISHER_PROTOCOL = 'moq' satisfies Protocol;

/** How agents from before version 5 publish a preview, in the order they were told to: MoQ where taken, else RTMP. */
const LEGACY_PREVIEW_PROTOCOLS = ['moq', 'rtmp'] as const satisfies readonly Protocol[];

/** The configuration as versions before 5 are told it: by MoQ where the gateway takes it, and nothing else. */
export function withMoqPublishers(configuration: PlannedDeviceConfiguration): MoqDeviceConfiguration {
  const { mediamtx, obs, ...rest } = configuration;
  const told: MoqDeviceConfiguration = rest;
  if (mediamtx !== undefined) {
    const moq = mediamtx.publishers.filter(publisher => publisher.ingest.includes(LEGACY_PUBLISHER_PROTOCOL));
    const publishers = moq.map(({ exposureId, connect, path }): ExposurePublisher => ({
      exposureId,
      connect: { ...connect, protocol: LEGACY_PUBLISHER_PROTOCOL },
      path
    }));
    // A path made only to feed a hop left out goes with it; one a hop told is read from stays.
    const read = new Set(publishers.map(publisher => publisher.path));
    const left = new Set(mediamtx.publishers.filter(publisher => !moq.includes(publisher)).map(p => p.exposureId));
    const paths = mediamtx.paths.filter(path => !left.has(path.exposureId) || read.has(path.name));
    told.mediamtx = { ...mediamtx, paths, publishers };
  }
  if (obs !== undefined) {
    const previews = obs.previews.flatMap(({ ingest, connect, ...preview }): SignedObsPreview[] => {
      const protocol = LEGACY_PREVIEW_PROTOCOLS.find(candidate => ingest.includes(candidate));
      return protocol === undefined ? [] : [{ ...preview, connect: { ...connect, protocol } }];
    });
    told.obs = { ...obs, previews };
  }
  return told;
}
