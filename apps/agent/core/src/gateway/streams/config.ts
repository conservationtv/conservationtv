import { pipeline } from '@conservationtv/mediamtx';
import type { MediamtxAuth } from '@conservationtv/studio-sdk';
import { z } from 'zod';
import { common, renderYaml } from '../../mediamtx/config.ts';
import { auth } from './builders/auth.ts';
import { forwards } from './builders/forwards.ts';
import { paths } from './builders/paths.ts';
import { publishers } from './builders/publishers.ts';
import { server } from './builders/server.ts';
import { tls } from './builders/tls.ts';
import type { MediamtxPaths, MediamtxPreviewPath } from './paths.ts';
import type { MediamtxPorts } from './ports.ts';
import { SizesSchema } from './sizes.ts';
import type { MediamtxReach } from './reach.ts';
import type { TlsFiles } from './tls.ts';

// The config MediaMTX serves, assembled by the common step (mediamtx/config.ts) and the steps in builders/ from the
// ports its servers listen on, the paths the spec names and those shows' previews are published to, the exposures it
// publishes by MoQ or pushes by URL, who it admits and the certificate it serves TLS with.

/** Where MediaMTX's servers and the agent's listen (ports.ts), and how they reach each other (reach.ts). */
export interface MediamtxListening {
  ports: MediamtxPorts;
  reach: MediamtxReach;
}

/**
 * An exposure the agent publishes to a MoQ relay, from the path its own MediaMTX serves it at: its publisher (the moq
 * CLI) reads the path from MediaMTX itself, through a path of its own pulling it
 * (builders/publishers.ts), and publishes it as the one broadcast readers watch under the exposure's path, with a
 * catalog of its own saying what it carries. The agent reads that back through the relay
 * (relay-check.ts). Its relay and token are never on its command line: it holds the relays the agent sends on its
 * relays socket (sockets.ts), the URL with the token beside it, so a renewal reaches it in band, and neither MediaMTX's
 * config (for a path with a source) nor the agent's run of it (for a pushed path, pushed.ts) changes with one.
 */
export const MoqPublisherSchema = z
  .object({
    exposureId: z.string(),
    /** The path of this MediaMTX it reads the exposure from. */
    path: z.string(),
    /** The relay URL to dial at the exposure's path, in place of the `connect` ask it came from. */
    connect: z.url(),
    /** What admits it there, presented at connect and in band on renewal; absent where `connect` carries it. */
    token: z.string().optional(),
    /**
     * The same exposure's URL at a second relay that admits `token`, held at once as its standby (peers.ts): where it
     * publishes from the moment the first goes. None for a relay held alone.
     */
    standby: z.url().optional(),
    /** The broadcast under it, which readers watch. */
    broadcast: z.string().min(1),
    /**
     * The smaller pictures it carries beside its source's own (sizes.ts), each made by the camera (read by the
     * publisher) or by `moq transcode`. None, and it carries its source's picture alone.
     */
    sizes: SizesSchema.optional()
  })
  .strict();
export type MoqPublisher = z.output<typeof MoqPublisherSchema>;

/**
 * An exposure the agent pushes to a gateway by URL, from the path its own MediaMTX serves it at: MediaMTX forwards the
 * path there as it is (builders/forwards.ts). `dest` is where, as MediaMTX names it (`whips:` for WebRTC's WHIP),
 * carrying what admits it (a token, a stream key, SRT's stream ID and passphrase), and `whipBearerToken` the token a
 * WHIP endpoint is presented, in place of the `connect` ask they came from. Never logged: MediaMTX's log lines are
 * filtered of them (redact.ts).
 */
export const MediamtxForwardSchema = z
  .object({
    exposureId: z.string().min(1),
    path: z.string().min(1),
    dest: z.string().min(1),
    whipBearerToken: z.string().optional()
  })
  .strict();
export type MediamtxForward = z.output<typeof MediamtxForwardSchema>;

/** Where the agent hosts a publisher's sockets, by its exposure (sockets.ts). */
export interface PublisherSockets {
  pathOf(use: 'relays' | 'status', exposureId: string): string;
}

/**
 * The exposures MediaMTX publishes, the moq CLI they run, installed (or the build the agent is given), and where each
 * finds the sockets the agent hosts for it.
 */
export interface MoqPublishing {
  moq: string;
  publishers: MoqPublisher[];
  sockets: PublisherSockets;
}

/** What MediaMTX serves, and who it admits. */
export interface MediamtxServing {
  paths: MediamtxPaths;
  /** The paths shows' outputs publish their previews to; none when it is left out. */
  previews?: MediamtxPreviewPath[];
  auth?: MediamtxAuth;
  /** Absent when it publishes nothing. */
  publishing?: MoqPublishing;
  /** The exposures it pushes to gateways by URL; none when it is left out. */
  forwards?: MediamtxForward[];
  /**
   * The hook every pushed path runs while it is published, telling the agent so (pushed.ts), the same for as long as
   * the agent runs; absent, they run none.
   */
  available?: string;
  /** The certificate it serves TLS with (tls.ts); absent, it serves everything in the clear. */
  tls?: TlsFiles;
  /**
   * The cameras whose clocks are trusted now, by host (cameras/clock.ts): their paths pass on the camera's own capture
   * times (`useAbsoluteTimestamp`, builders/clock.ts). None, and every frame is stamped as it reaches MediaMTX.
   */
  trustedClocks?: ReadonlySet<string>;
}

export const mediamtxConfig = pipeline(common, server, paths, publishers, forwards, auth, tls);

/** The config file's text. Throws if the config is unfit to serve, naming what made it so. */
export function renderConfig(params: MediamtxListening & MediamtxServing): Promise<string> {
  return renderYaml(mediamtxConfig, params);
}
