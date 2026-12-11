import { MediamtxConfigBuilder, type MediamtxConfigDraft } from '@conservationtv/mediamtx';
import { type MoqCliSockets, moqPublishArgs, moqPublishCommand, type PublishedSizes } from '../../../binaries/moq.ts';
import type { MediamtxListening, MediamtxServing, MoqPublisher, MoqPublishing, PublisherSockets } from '../config.ts';
import type { MediamtxReach } from '../reach.ts';
import { cameraSizePath, type Sizes } from '../sizes.ts';
import { absoluteTimestamps, originUrl } from './clock.ts';

/**
 * The path an exposure's publisher reads, and nothing else reads: MediaMTX pulls `from`, the path the exposure is read
 * from, into it while the publisher reads it. So a read of it is the publisher's by its name alone (`publishedFrom`),
 * however the publisher reads it and whatever else reads `from`, as a forward does (forwards.ts), from loopback too.
 */
export function publishPath(exposureId: string, from: string): string {
  return `_publish/${exposureId}/${from}`;
}

const PUBLISH_PATH = /^_publish\/[^/]+\/(.+)$/;

/** The path a publisher's own (`publishPath`) is pulled from; undefined for any other path. */
export function publishedFrom(path: string): string | undefined {
  return PUBLISH_PATH.exec(path)?.[1];
}

/**
 * Each size the camera makes for the exposure, at the path of this MediaMTX the publisher reads it from: pulled from the
 * camera only while it is read, as the exposure's own path is (the publisher reads each for as long as it runs).
 */
function addSizePaths(
  paths: MediamtxConfigDraft['paths'],
  publisher: MoqPublisher,
  trusted: ReadonlySet<string> | undefined
): void {
  for (const size of publisher.sizes?.camera ?? []) {
    paths[cameraSizePath(publisher.exposureId, size.shortSide)] = {
      source: size.url,
      sourceOnDemand: true,
      ...absoluteTimestamps(size.url, trusted)
    };
  }
}

/**
 * The sizes as the moq CLI is given them: each the camera makes by where it reads it, over RTSP. The sizes the camera
 * does not make (`transcoded`) are not the publisher's: they are `moq transcode`'s, a process of their own.
 */
function publishedSizes(
  exposureId: string,
  sizes: Sizes | undefined,
  reach: MediamtxReach
): PublishedSizes | undefined {
  if (sizes === undefined || sizes.camera.length === 0) return undefined;
  const camera = sizes.camera.map(({ width, height, bitrate, shortSide }) => {
    return { width, height, bitrate, url: `${reach.rtsp}/${cameraSizePath(exposureId, shortSide)}` };
  });
  return { camera };
}

/** What runs an exposure's publisher. */
export interface PublisherRun {
  binary: string;
  args: string[];
}

/** The sockets the agent hosts for an exposure's publisher (sockets.ts), the same for as long as the agent runs. */
export function publisherSockets(sockets: PublisherSockets, exposureId: string): MoqCliSockets {
  return { relays: sockets.pathOf('relays', exposureId), status: sockets.pathOf('status', exposureId) };
}

/**
 * The publisher of an exposure, without where it publishes (its sockets, `--relays-socket` and `--status-socket`, or
 * the same in its environment): the moq CLI reading its own path (`publishPath`), and the sizes the camera makes, over
 * RTSP, from this MediaMTX as a reader on the same machine, which needs no token (auth.ts).
 */
export function publisherRun(
  publisher: MoqPublisher,
  publishing: Pick<MoqPublishing, 'moq'>,
  reach: MediamtxReach
): PublisherRun {
  const { sizes, exposureId, broadcast } = publisher;
  const source = `${reach.rtsp}/${publishPath(exposureId, publisher.path)}`;
  return { binary: publishing.moq, args: moqPublishArgs(broadcast, source, publishedSizes(exposureId, sizes, reach)) };
}

/**
 * The publisher as MediaMTX runs it (`runOnInit`), publishing to the relays the agent sends on its relays socket: the
 * command names the exposure's sockets alone, so it never changes with a renewal, or a relay moved to.
 */
function publisherCommand(publisher: MoqPublisher, publishing: MoqPublishing, reach: MediamtxReach): string {
  const { sizes, exposureId, broadcast } = publisher;
  const source = `${reach.rtsp}/${publishPath(exposureId, publisher.path)}`;
  const sockets = publisherSockets(publishing.sockets, exposureId);
  return moqPublishCommand(publishing.moq, sockets, broadcast, source, publishedSizes(exposureId, sizes, reach));
}

/**
 * Each publisher, on a path of its own (`publishPath`) that pulls the path it publishes while the publisher reads it,
 * and runs it while MediaMTX runs, restarting it whenever it exits. Only the publisher reads the path, and its name
 * says whose it is and what it pulls. One reading a pushed path (no source: a pushed stream's ingest, docs/shows.md)
 * is the agent's to run instead, while the path is published (pushed.ts): its own path only pulls, and is a path
 * apart from the pushed one, so a publisher coming or going never changes the pushed path's config, which would have
 * MediaMTX close the path and make it again, cutting off its encoder. A renewed token changes no config at all: it
 * reaches the publisher on its relays socket. Each size the camera
 * makes for an exposure has a path too, which its publisher reads while a reader watches that size. Each passes on
 * its camera's capture times while that camera's clock is trusted (clock.ts), so the broadcast's catalog clock
 * (`sync.clock`) is the camera's; otherwise the agent's, as frames reach it.
 */
export const publishers = new MediamtxConfigBuilder<MediamtxListening & MediamtxServing>((serving, config) => {
  if (serving.publishing === undefined) return;
  const { publishing, reach } = serving;
  const pushed = new Set(serving.paths.filter(path => path.source === undefined).map(path => path.name));
  // Each publisher: the paths of the sizes its camera makes, which it reads; then its own path, pulling the one it
  // publishes, and, unless the agent runs it for a pushed path, running it.
  for (const publisher of publishing.publishers) {
    addSizePaths(config.paths, publisher, serving.trustedClocks);
    const name = publishPath(publisher.exposureId, publisher.path);
    const pull = {
      source: `${reach.rtsp}/${publisher.path}`,
      sourceOnDemand: true,
      rtspTransport: 'tcp' as const,
      ...absoluteTimestamps(originUrl(serving.paths, publisher.path), serving.trustedClocks)
    };
    if (pushed.has(publisher.path)) config.paths[name] = pull;
    else
      config.paths[name] = {
        ...pull,
        runOnInit: publisherCommand(publisher, publishing, reach),
        runOnInitRestart: true
      };
  }
});
