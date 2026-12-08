import { defineBinary, reportsVersion } from '@conservationtv/converge/binaries';
import type { z } from 'zod';
import { mediamtxCommand } from '../mediamtx/command.ts';

/**
 * conservation.tv's build of the moq CLI (https://github.com/conservationtv/moq, CONSERVATIONTV.md there): upstream's
 * at the generation our relays run, with transcoding built in, and the sizes of one camera published as one broadcast
 * (`import rtmp --camera-size`/`--size`). Released by that repository's workflow on a `v<version>` tag, as a tarball per
 * platform (a zip on Windows) with the executable at its top level, and `--version` reports the version. The agent runs
 * it for every MoQ job: publishing an exposure, and an OBS output's inputs and previews.
 */
export const moqBinary = defineBinary({ name: 'moq', checks: [reportsVersion()] });
export type MoqManifest = z.output<typeof moqBinary.schema>;

const VERSION = '0.14.20-ctv.1';

function release(target: string, extension: 'tar.gz' | 'zip') {
  return { url: `https://github.com/conservationtv/moq/releases/download/v${VERSION}/moq-${target}.${extension}` };
}

/** The moq CLI the agent runs. The checksums are the release's `SHA256SUMS`. */
export const MOQ_MANIFEST: MoqManifest = {
  name: 'moq',
  version: VERSION,
  artifacts: {
    'darwin-arm64': {
      ...release('aarch64-apple-darwin', 'tar.gz'),
      checksum: 'sha256:79aa0c7467f5b32df9e61832b4f8c23f6130becadbce778ef10962f89e9789ca',
      format: 'tar'
    },
    'linux-x64': {
      ...release('x86_64-unknown-linux-gnu', 'tar.gz'),
      checksum: 'sha256:1b7deb026cf263f6fd4dea4ca9ebe84d3bd9c86fcf2e4a0fe2f3530f37f58e0b',
      format: 'tar'
    },
    'linux-arm64': {
      ...release('aarch64-unknown-linux-gnu', 'tar.gz'),
      checksum: 'sha256:a89c1cb02d703afe35ac375c55c51d2cb9c7ff6e99c35b6c641f9e4a89907a11',
      format: 'tar'
    },
    'win32-x64': {
      ...release('x86_64-pc-windows-msvc', 'zip'),
      checksum: 'sha256:4efe8248e9f3570510352866cb1c5b261701871e97e7fbadff01bec68a07f085',
      format: 'zip'
    }
  }
};

/** A size the camera encodes itself, pulled over RTMP from a path of this MediaMTX while it is watched. */
export interface PublishedCameraSize {
  width: number;
  height: number;
  bitrate: number;
  /** Where it is read, `rtmp://…/<path>`. */
  url: string;
}

/** A size the moq CLI makes itself from the source's picture, by its shorter side. */
export interface PublishedTranscodedSize {
  shortSide: number;
  bitrate: number;
}

/** The smaller pictures an exposure's publisher puts beside its source's own (gateway/streams/sizes.ts). */
export interface PublishedSizes {
  camera: PublishedCameraSize[];
  transcoded: PublishedTranscodedSize[];
}

/**
 * The moq CLI's arguments for pulling `source` over RTMP from a MediaMTX on the same machine, with `sizes` beside it if
 * any, and publishing them as `broadcast` at the relay it is given as `--connect` before them, or as `MOQ_CONNECT` in
 * its environment. Given sizes, the broadcast's pictures are named `video/<shorter side>p` and its sound `audio/source`,
 * as Go live's are.
 */
export function moqPublishArgs(broadcast: string, source: string, sizes?: PublishedSizes): string[] {
  const camera = (sizes?.camera ?? []).flatMap(size => [
    '--camera-size',
    `${size.width}x${size.height}@${size.bitrate}=${size.url}`
  ]);
  const transcoded = (sizes?.transcoded ?? []).flatMap(size => ['--size', `${size.shortSide}@${size.bitrate}`]);
  return ['import', '--broadcast', broadcast, 'rtmp', '--connect', source, ...camera, ...transcoded];
}

/**
 * The moq CLI (`moq`, installed) pulling `source` over RTMP from a MediaMTX on the same machine, with `sizes` beside it,
 * and publishing them as `broadcast` at `connect`, the relay URL carrying its token. For MediaMTX to run directly
 * (`runOnInit`).
 */
export function moqPublishCommand(
  moq: string,
  connect: string,
  broadcast: string,
  source: string,
  sizes?: PublishedSizes
): string {
  return mediamtxCommand(moq, '--connect', connect, ...moqPublishArgs(broadcast, source, sizes));
}
