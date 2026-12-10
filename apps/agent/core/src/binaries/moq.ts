import { defineBinary, reportsVersion } from '@conservationtv/converge/binaries';
import { MOQ_CLI_VERSION, MOQ_WIRE } from '@conservationtv/moq-generation';
import type { z } from 'zod';
import { mediamtxCommand } from '../mediamtx/command.ts';

/**
 * conservation.tv's build of the moq CLI (https://github.com/conservationtv/moq, CONSERVATIONTV.md there): upstream's
 * at the platform's one MoQ generation (packages/moq-generation), with transcoding built in, and the sizes of one camera published as one broadcast
 * (`import rtmp --camera-size`/`--size`). Released by that repository's workflow on a `v<version>` tag, as a tarball per
 * platform (a zip on Windows) with the executable at its top level, and `--version` reports the version. The agent runs
 * it for every MoQ job: publishing an exposure, and an OBS output's inputs and previews, each input sending the
 * rendition that suits the size the show draws it at (`export rtmp --control`, output/obs/drawn-sizes.ts).
 */
export const moqBinary = defineBinary({ name: 'moq', checks: [reportsVersion()] });
export type MoqManifest = z.output<typeof moqBinary.schema>;

const VERSION = MOQ_CLI_VERSION;

function release(target: string, extension: 'tar.gz' | 'zip') {
  return { url: `https://github.com/conservationtv/moq/releases/download/v${VERSION}/moq-${target}.${extension}` };
}

/**
 * The moq CLI the agent runs. The checksums are the release's `SHA256SUMS`.
 *
 * TODO(moq-022-fork): these four are still v0.14.20-ctv.2's. Paste v0.22.2-ctv.1's once the fork is rebased onto
 * upstream's libmoq-v0.22.2 and released; until then every download fails its checksum, by design.
 */
export const MOQ_MANIFEST: MoqManifest = {
  name: 'moq',
  version: VERSION,
  artifacts: {
    'darwin-arm64': {
      ...release('aarch64-apple-darwin', 'tar.gz'),
      checksum: 'sha256:0396270bfa4b4f9958141a8fd6229bc5d70b4d8429ec5f7d96e040decbcce5c6',
      format: 'tar'
    },
    'linux-x64': {
      ...release('x86_64-unknown-linux-gnu', 'tar.gz'),
      checksum: 'sha256:8fa8b57805057087b30f09fb658d072b3e9a021a689638017518b19407bf2ab0',
      format: 'tar'
    },
    'linux-arm64': {
      ...release('aarch64-unknown-linux-gnu', 'tar.gz'),
      checksum: 'sha256:d0cb826baad36749e6ece60250017c1eb5e733466c6fe75f7531db0482ea7973',
      format: 'tar'
    },
    'win32-x64': {
      ...release('x86_64-pc-windows-msvc', 'zip'),
      checksum: 'sha256:0ad081db129f707a221c942450a3ca0746cc1396cf12c724d70b2fe951fce2b7',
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

/** The CLI's global flag restricting the wire versions it offers to the one every hop speaks. */
export const MOQ_WIRE_ARGS: readonly string[] = ['--connect-version', MOQ_WIRE];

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
  return [...MOQ_WIRE_ARGS, 'import', '--broadcast', broadcast, 'rtmp', '--connect', source, ...camera, ...transcoded];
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
