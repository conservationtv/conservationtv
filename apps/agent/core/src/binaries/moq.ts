import { defineBinary, reportsVersion } from '@conservationtv/converge/binaries';
import { MOQ_CLI_VERSION, MOQ_WIRE } from '@conservationtv/moq-generation';
import type { z } from 'zod';
import { mediamtxCommand } from '../mediamtx/command.ts';

/**
 * conservation.tv's build of the moq CLI (https://github.com/conservationtv/moq, CONSERVATIONTV.md there): upstream's
 * 0.22.2 at the platform's one MoQ generation (packages/moq-generation), with transcoding built in, and the sizes of
 * one camera pulled over RTSP as one broadcast (`import rtsp --camera-size`). Released by that repository's workflow on
 * a `v<version>` tag, as a tarball per platform (a zip on Windows) with the executable at its top level, and
 * `--version` reports the version. The agent runs it for every MoQ job: publishing an exposure over RTSP from its
 * MediaMTX, and an OBS output's inputs and previews, each input sending the rendition that suits the size the show
 * draws it at (`export rtmp --rendition-selection-socket`, output/obs/drawn-sizes.ts). Every long-lived one holds the
 * relays the agent sends it on its `--relays-socket`, with their tokens, renewed in band, and tells the agent how each
 * relay link is doing on its `--status-socket` (gateway/streams/sockets.ts): no relay URL or token is ever on its
 * command line. Sizes the camera does not make itself are upstream's `moq transcode`, a process of their own, not the
 * publisher's.
 */
export const moqBinary = defineBinary({ name: 'moq', checks: [reportsVersion()] });
export type MoqManifest = z.output<typeof moqBinary.schema>;

const VERSION = MOQ_CLI_VERSION;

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
      checksum: 'sha256:8e641ccbfef941f417ba0aaa6c0a500618ff708c1f9064a9b6d9b543023b2e8c',
      format: 'tar'
    },
    'linux-x64': {
      ...release('x86_64-unknown-linux-gnu', 'tar.gz'),
      checksum: 'sha256:7f824a7e9ec030d640993515f6fd8bb83c51b03ed82cf3236983b0e06d3c06a9',
      format: 'tar'
    },
    'linux-arm64': {
      ...release('aarch64-unknown-linux-gnu', 'tar.gz'),
      checksum: 'sha256:9182d070e85f2f0453d6a0e9c52af9ec277c9000046ff6d3097d1733c39f68a1',
      format: 'tar'
    },
    'win32-x64': {
      ...release('x86_64-pc-windows-msvc', 'zip'),
      checksum: 'sha256:017391aee7a7f859e0d82cffbd13eae208ebb9873d7acb4e893b6ce0e09dc996',
      format: 'zip'
    }
  }
};

/** A size the camera encodes itself, pulled over RTSP from a path of this MediaMTX for as long as the publisher runs. */
export interface PublishedCameraSize {
  width: number;
  height: number;
  bitrate: number;
  /** Where it is read, `rtsp://…/<path>`. */
  url: string;
}

/**
 * A size `moq transcode` makes of an exposure's picture, beside it (gateway/streams/sizes.ts): its shorter side, and
 * the bitrate it is encoded at.
 */
export interface PublishedTranscodedSize {
  shortSide: number;
  bitrate: number;
}

/** The camera's other sizes an exposure's publisher puts beside its source's own picture (gateway/streams/sizes.ts). */
export interface PublishedSizes {
  camera: PublishedCameraSize[];
}

/** The CLI's global flag restricting the wire versions it offers to the one every hop speaks. */
export const MOQ_WIRE_ARGS: readonly string[] = ['--connect-version', MOQ_WIRE];

/**
 * How long one dial of a relay may take, handshake included. The CLI's default is 30 s, so a relay that restarted was
 * dialed again only ~31 s later; every relay the agent dials is a round trip or two away.
 */
export const MOQ_CONNECT_TIMEOUT = '5s';

/** The global flags of every long-lived moq CLI the agent runs: its wire version, and how long a dial may take. */
export const MOQ_LONG_LIVED_ARGS: readonly string[] = [...MOQ_WIRE_ARGS, '--connect-timeout', MOQ_CONNECT_TIMEOUT];

/** Where a long-lived moq CLI finds the sockets the agent hosts for it (gateway/streams/sockets.ts). */
export interface MoqCliSockets {
  /** The relays to hold, with their tokens (`--relays-socket`). */
  relays: string;
  /** Where to say how its session is doing (`--status-socket`). */
  status: string;
  /** The size an OBS input is drawn at, for `export rtmp` (`--rendition-selection-socket`). */
  renditionSelection?: string;
}

/** A long-lived moq CLI's sockets, and their secret, as the environment the agent runs it with names them. */
export interface MoqSocketsEnv {
  MOQ_SOCKET_SECRET: string;
  MOQ_RELAYS_SOCKET: string;
  MOQ_STATUS_SOCKET: string;
  MOQ_RENDITION_SELECTION_SOCKET?: string;
}

/**
 * The sockets as a CLI the agent runs itself takes them, in its environment, with the host's secret: its flags' own
 * variables (`MOQ_RELAYS_SOCKET` and the like).
 */
export function moqSocketsEnv(sockets: MoqCliSockets, secret: Pick<MoqSocketsEnv, 'MOQ_SOCKET_SECRET'>): MoqSocketsEnv {
  const env = { ...secret, MOQ_RELAYS_SOCKET: sockets.relays, MOQ_STATUS_SOCKET: sockets.status };
  const selection = sockets.renditionSelection;
  return selection === undefined ? env : { ...env, MOQ_RENDITION_SELECTION_SOCKET: selection };
}

/**
 * The moq CLI's arguments for pulling `source` over RTSP from a MediaMTX on the same machine, with the camera's `sizes`
 * beside it if any, and publishing them as `broadcast` at the relays its relays socket names, given as
 * `--relays-socket` before them, or as `MOQ_RELAYS_SOCKET` in its environment. The broadcast's pictures are named
 * `video/<shorter side>p` and its sound `audio/source`, as Go live's are, on the one clock the RTSP sessions share.
 * It reports on itself (`--report`): a `stats.json` track its catalog names, about once a second while read, of what it
 * sent and how its uplink carries it, which the agent reads back through the relay (gateway/streams/relay-check.ts).
 */
export function moqPublishArgs(broadcast: string, source: string, sizes?: PublishedSizes): string[] {
  const camera = (sizes?.camera ?? []).flatMap(size => [
    '--camera-size',
    `${size.width}x${size.height}@${size.bitrate}=${size.url}`
  ]);
  return [
    ...MOQ_LONG_LIVED_ARGS,
    'import',
    '--broadcast',
    broadcast,
    '--report',
    'rtsp',
    '--connect',
    source,
    ...camera
  ];
}

/**
 * The moq CLI (`moq`, installed) pulling `source` over RTSP from a MediaMTX on the same machine, with `sizes` beside it,
 * and publishing them as `broadcast` at the relays the agent sends on its relays socket, telling it how each link is
 * doing on its status socket. For MediaMTX to run directly (`runOnInit`): the sockets' paths are the same for as long
 * as the agent runs, so the command never changes with a renewal; their secret is in MediaMTX's environment, which
 * the CLI inherits, never on the command line.
 */
export function moqPublishCommand(
  moq: string,
  sockets: MoqCliSockets,
  broadcast: string,
  source: string,
  sizes?: PublishedSizes
): string {
  const flags = ['--relays-socket', sockets.relays, '--status-socket', sockets.status];
  return mediamtxCommand(moq, ...flags, ...moqPublishArgs(broadcast, source, sizes));
}

/**
 * How an OBS input's `export rtmp` paces what it pushes into the program MediaMTX: each frame held back `delay` and
 * released then, counted from its arrival (`arrival`, the CLI's default) or from its capture on the broadcast's own
 * clock (`capture`, conservationtv/moq's `--delay-from capture`). Counted from capture, inputs with one delay go out in
 * step, whatever their paths' latencies: a broadcast that advertises no clock (`sync.clock`) is counted from arrival
 * instead, and the CLI warns that it is (`MOQ_EXPORT_UNCLOCKED`).
 */
export interface MoqExportPacing {
  /** A duration as the CLI takes it: `800ms`. Never zero when counted from capture, which the CLI refuses. */
  delay: string;
  delayFrom?: 'arrival' | 'capture';
}

/** What `export rtmp --delay-from capture` says, as a warning, of a broadcast it counts from arrival after all. */
export const MOQ_EXPORT_UNCLOCKED = 'the broadcast advertises no clock';

/** What `export rtmp` says, as a warning, of each frame it drops for missing its release deadline (`--delay`). */
export const MOQ_EXPORT_LATE = 'frame missed its deadline; dropped';

/**
 * The moq CLI's arguments for reading `broadcast` at the relays its relays socket names (`MOQ_RELAYS_SOCKET` in its
 * environment) and pushing it over RTMP to `target`, a MediaMTX path as `rtmp://host:port/<app>/<key>`, paced as
 * `pacing` says.
 */
export function moqExportArgs(broadcast: string, target: string, pacing: MoqExportPacing): string[] {
  const args = [...MOQ_LONG_LIVED_ARGS, '--broadcast', broadcast, 'export', 'rtmp', '--connect', target];
  args.push('--delay', pacing.delay);
  if (pacing.delayFrom === 'capture') args.push('--delay-from', 'capture');
  return args;
}

/** What `moq transcode` adds to the broadcast it reads, naming the one it publishes beside it (its `--output`). */
export const MOQ_TRANSCODE_SUFFIX = '/transcode.hang';

/**
 * The broadcast a reader told of `broadcast` finds its publisher's at: the one `moq transcode` reads, for one it
 * publishes (`<broadcast>/transcode.hang`); otherwise `broadcast` itself.
 */
export function sourceBroadcast(broadcast: string): string {
  return broadcast.endsWith(MOQ_TRANSCODE_SUFFIX) ? broadcast.slice(0, -MOQ_TRANSCODE_SUFFIX.length) : broadcast;
}

/**
 * The moq CLI's arguments for making `sizes` of `broadcast` while they are watched, published beside it as
 * `<broadcast>/transcode.hang` (upstream's `moq transcode`), at the relays its relays socket names: each size as a
 * `--rung` of its shorter side and bitrate. Its catalog refers to every picture and sound of `broadcast` beside the
 * sizes it makes, and it decodes the largest picture it can, only while one of them is watched.
 */
export function moqTranscodeArgs(broadcast: string, sizes: readonly PublishedTranscodedSize[]): string[] {
  const rungs = sizes.flatMap(size => ['--rung', `${size.shortSide}:${size.bitrate}`]);
  return [...MOQ_LONG_LIVED_ARGS, '--broadcast', broadcast, 'transcode', ...rungs];
}
