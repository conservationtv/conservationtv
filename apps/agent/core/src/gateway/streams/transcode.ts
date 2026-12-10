import { createHash } from 'node:crypto';
import { access, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { AttachedProcess, type Run } from '@conservationtv/converge/process';
import { getLogger } from '@logtape/logtape';
import { type MoqCliSockets, moqSocketsEnv, moqTranscodeArgs } from '../../binaries/moq.ts';
import type { RelayReach } from '../../relays.ts';
import type { MoqPublisher } from './config.ts';
import { peerEntries } from './peers.ts';
import { type MoqSockets, type MoqStatus, type SocketUse, statusRelay } from './sockets.ts';

const logger = getLogger(['agent', 'mediamtx', 'transcode']);

// The made sizes of each exposure the agent publishes (sizes.ts, `transcoded`): upstream's `moq transcode`, a process
// of its own beside the exposure's publisher, run by the agent itself rather than by MediaMTX, so MediaMTX's config
// never changes with an exposure's made sizes:
//
//   moq import  ─▶ <exposure>/live.hang                     the publisher (builders/publishers.ts, pushed.ts)
//   moq transcode --broadcast live.hang --rung 360:300000   reads it back through the relay while a size it makes is
//               ─▶ <exposure>/live.hang/transcode.hang      watched, and refers to every picture of live.hang's
//
// It publishes beneath the exposure's root and reads its publisher's broadcast there, so it is admitted by the
// publisher's own credential, and holds the publisher's relays: the one it was placed on at cost 1 and its standby at
// cost 100 (peers.ts), on relays and status sockets of its own (sockets.ts, one per use per process). A renewed token,
// or a relay moved to, is a new line on its relays socket, and restarts nothing; changed sizes restart it, and only it.
// An exposure with no made sizes runs none, and neither does one published to a relay that reads its token from the
// path (the Cloudflare gateway), whose readers are told of `live.hang` alone.

/** How long a transcoder may take to reach its status socket once started. */
const READY_TIMEOUT_MS = 30_000;

/** Whether the exposure has a transcoder of its own: it has made sizes, at a relay that renews in band. */
export function transcodes(publisher: MoqPublisher): boolean {
  return (publisher.sizes?.transcoded.length ?? 0) > 0 && publisher.token !== undefined;
}

/** The name an exposure's transcoder's sockets are hosted by, apart from its publisher's. */
export function transcoderName(exposureId: string): string {
  return `transcode/${exposureId}`;
}

/** The sockets the agent hosts for an exposure's transcoder (sockets.ts), the same for as long as the agent runs. */
export function transcoderSockets(sockets: Pick<MoqSockets, 'pathOf'>, exposureId: string): MoqCliSockets {
  const name = transcoderName(exposureId);
  return { relays: sockets.pathOf('relays', name), status: sockets.pathOf('status', name) };
}

/**
 * The exposure's transcoder's sockets hosted: its relays socket sending the publisher's relays and token, and its
 * status socket heard by `onStatus`. Returns them, as `[use, name]`, for the host to keep.
 */
export function hostTranscoderSockets(
  sockets: Pick<MoqSockets, 'relays' | 'status'>,
  publisher: MoqPublisher,
  onStatus: (status: MoqStatus) => void
): [SocketUse, string][] {
  const name = transcoderName(publisher.exposureId);
  sockets.relays(name).set(peerEntries(publisher));
  sockets.status(name, onStatus);
  return [
    ['relays', name],
    ['status', name]
  ];
}

/** What the transcoders are run with: the moq CLI, the sockets the agent hosts for them, and every publisher. */
export interface Transcoding {
  moq: string;
  sockets: Pick<MoqSockets, 'pathOf' | 'env' | 'admissions'>;
  publishers: MoqPublisher[];
}

/**
 * The exposure's transcoder's run: the moq CLI making its made sizes of its broadcast, with its sockets in its
 * environment. Its key is what it runs, so changed sizes (or a changed broadcast) are a new process, and a renewed
 * token, which is not in it, never is.
 */
export function transcoderRun(publisher: MoqPublisher, transcoding: Omit<Transcoding, 'publishers'>): Run {
  const { moq, sockets } = transcoding;
  const args = moqTranscodeArgs(publisher.broadcast, publisher.sizes?.transcoded ?? []);
  const paths = transcoderSockets(sockets, publisher.exposureId);
  const env = { NO_COLOR: '1', ...moqSocketsEnv(paths, sockets.env) };
  const key = createHash('sha256')
    .update(JSON.stringify([moq, args, paths]))
    .digest('hex');
  return { key, binary: moq, args, env };
}

/** What runs one transcoder: converge's AttachedProcess, or a stand-in for it. */
export type TranscoderProcess = Pick<AttachedProcess, 'ensure' | 'stop' | 'dispose'>;

/** Makes the process for an exposure's transcoder, taken to answer while `answering` says it does. */
export type TranscoderProcesses = (exposureId: string, answering: () => boolean) => TranscoderProcess;

/** The agent's own: an AttachedProcess in a folder of the exposure's beneath `directory`. */
export function attachedTranscoders(directory: string): TranscoderProcesses {
  return (exposureId, answering) => {
    const probe = () => Promise.resolve(answering());
    return new AttachedProcess(join(directory, exposureId), { name: 'moq', probe, readyTimeoutMs: READY_TIMEOUT_MS });
  };
}

/**
 * The exposures beneath `directory` whose transcoder's pidfile is still there (`<exposure>/moq.pid`): what an agent
 * stopped outright may have left running.
 */
export function pidfileTranscoders(directory: string): () => Promise<string[]> {
  return async () => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    const found = await Promise.all(
      entries
        .filter(entry => entry.isDirectory())
        .map(async entry => {
          const pidfile = join(directory, entry.name, 'moq.pid');
          const left = await access(pidfile).then(
            () => true,
            () => false
          );
          return left ? [entry.name] : [];
        })
    );
    return found.flat();
  };
}

/**
 * Each exposure's transcoder, run while it has made sizes (`transcodes`), and no other. `set` says which there are.
 * On the first, a transcoder an earlier agent left running for an exposure not wanted now (`leftBehind`) is stopped:
 * nothing else would ever ask for its exposure's process again.
 */
export class Transcoders {
  private transcoding: Omit<Transcoding, 'publishers'> | undefined = undefined;
  /** The exposures whose sizes are made, by ID. */
  private wanted = new Map<string, MoqPublisher>();
  /**
   * Each exposure's process, kept while it is wanted or still stopping: one is only ever made once the last for its
   * exposure has gone, as they share its folder and pidfile.
   */
  private readonly processes = new Map<string, TranscoderProcess>();
  /** How many clients each exposure's status socket had admitted as its transcoder last started. */
  private readonly startedAt = new Map<string, number>();

  /** Whether those an earlier agent left behind have been looked for yet. */
  private swept = false;

  constructor(
    private readonly make: TranscoderProcesses,
    private readonly leftBehind: () => Promise<string[]> = () => Promise.resolve([])
  ) {}

  /** Run a transcoder for each of these publishers with made sizes, and no other. */
  set(transcoding: Transcoding | undefined): void {
    this.transcoding = transcoding && { moq: transcoding.moq, sockets: transcoding.sockets };
    const wanted = (transcoding?.publishers ?? []).filter(transcodes);
    this.wanted = new Map(wanted.map(publisher => [publisher.exposureId, publisher]));
    this.sync();
    if (this.swept) return;
    this.swept = true;
    void this.sweep();
  }

  /**
   * Stop each transcoder an earlier agent left behind for an exposure not wanted now: a process of its own is made for
   * it, which stops the one its pidfile names (taken to answer, as before any start) and is forgotten once it has.
   */
  private async sweep(): Promise<void> {
    const left = await this.leftBehind().catch((error: Error) => {
      logger.warn('Transcoders left behind could not be looked for: {error}', { error });
      return [];
    });
    const orphans = left.filter(exposureId => !this.wanted.has(exposureId) && !this.processes.has(exposureId));
    for (const exposureId of orphans) {
      logger.info('Stopping the transcoder an earlier agent left running for {exposureId}', { exposureId });
      this.processes.set(
        exposureId,
        this.make(exposureId, () => this.answering(exposureId))
      );
    }
    if (orphans.length > 0) this.sync();
  }

  /** Stop every transcoder. */
  async close(): Promise<void> {
    this.set(undefined);
    await Promise.all([...this.processes.values()].map(process => process.stop()));
  }

  dispose(): void {
    for (const process of this.processes.values()) process.dispose();
    this.processes.clear();
  }

  /**
   * Each wanted exposure's transcoder running what it is wanted to, and every other stopped: one no longer wanted is
   * forgotten once it has stopped, unless it is wanted again meanwhile. Each start is ensured with its run, which keeps
   * one already running for the same key (a renewal), and replaces it for another (changed sizes).
   */
  private sync(): void {
    const { transcoding } = this;
    for (const [exposureId, process] of this.processes) {
      if (transcoding !== undefined && this.wanted.has(exposureId)) continue;
      void process.stop().then(() => {
        if (this.processes.get(exposureId) !== process || this.wanted.has(exposureId)) return;
        this.processes.delete(exposureId);
        this.startedAt.delete(exposureId);
      });
    }
    if (transcoding === undefined) return;
    for (const [exposureId, publisher] of this.wanted) {
      let process = this.processes.get(exposureId);
      if (process === undefined) {
        process = this.make(exposureId, () => this.answering(exposureId));
        this.processes.set(exposureId, process);
      }
      const run = transcoderRun(publisher, transcoding);
      // Each start counts the admissions from then: an earlier process's, gone, never answers for the new one.
      const prepare = () => {
        this.startedAt.set(exposureId, this.admissions(exposureId));
        return Promise.resolve();
      };
      process.ensure({ ...run, prepare }, AbortSignal.timeout(READY_TIMEOUT_MS)).catch((error: Error) => {
        logger.error('Making the sizes of {exposureId} failed: {error}', { exposureId, error });
      });
    }
  }

  /**
   * Whether the exposure's transcoder has reached its status socket since it last started. Before this agent first
   * starts one, a transcoder its pidfile names (one an agent killed outright left behind, holding sockets gone with
   * it) is taken to answer, so it is stopped before the first starts.
   */
  private answering(exposureId: string): boolean {
    const started = this.startedAt.get(exposureId);
    return started === undefined || this.admissions(exposureId) > started;
  }

  private admissions(exposureId: string): number {
    return this.transcoding?.sockets.admissions('status', transcoderName(exposureId)) ?? 0;
  }
}

/** What an exposure's transcoder says of its session: a refusal as expired asks for its credential again at once. */
export function transcoderStatus(exposureId: string, status: MoqStatus, reach: Pick<RelayReach, 'expired'>): void {
  if (status.state === 'refused' && status.kind === 'expired') return reach.expired(exposureId);
  const relay = statusRelay(status);
  if (status.state === 'refused') {
    logger.error('{relay} refused the transcoder of {exposureId}: {kind}', { relay, exposureId, kind: status.kind });
    return;
  }
  logger.debug('The transcoder of {exposureId} says its link to {relay} is {state}', {
    exposureId,
    relay,
    state: status.state
  });
}
