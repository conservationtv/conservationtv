import { join } from 'node:path';
import type { Client } from '@conservationtv/studio-sdk';
import { BehaviorSubject } from 'rxjs';
import { PathHolds } from '../../mediamtx/hold.ts';
import { DrawnSizes, type DrawnSize } from './drawn-sizes.ts';
import { inputOf, inputPath, type ProgramMediamtx } from './program.ts';
import type { RelayReach } from '../../relays.ts';
import { type Delivery, Relay, RESTART_SPACING_MS, RETRY_MS, stillGood, StudioTooOldError } from './relay.ts';

// The streams OBS plays, whoever drives its scenes: the show (output/show/ctv-stream.ts), or something outside the
// studio. OBS reads any of its organisation's streams from the program MediaMTX, at `inputs/<stream>` (program.ts),
// whatever delivers it, and the agent relays it there for as long as something reads it:
//
//   OBS reads inputs/<s>  ─▶  MediaMTX runs the demand launcher (`runOnDemand`, mediamtx/hold.ts)
//                               │ holds a request to the agent's hold server open while it runs
//                               ▼
//   a relay per stream (relay.ts), by whatever the studio API says delivers it:
//     MoQ          moq --broadcast <name> export rtmp --connect rtmp://…/inputs/<s>       (MOQ_CONNECT=<relay?jwt=…>)
//                    --control http://127.0.0.1:…/<secret>/<s>   the size the show draws it at (drawn-sizes.ts)
//     RTSP, RTMP   mediamtx pull.yml: its one path pulling the gateway, forwarding to rtmp://…/inputs/<s>
//
// The launcher's one request says which path is wanted and, by staying open, for how long: MediaMTX runs it when a
// reader comes to the path while nothing publishes there, and stops it as soon as nothing reads the path for
// `runOnDemandCloseAfter` (program.ts), as soon as what publishes there goes, or once MediaMTX itself is gone. Each
// launcher's hold has a relay of its own, started as the hold comes and stopped as it goes, so a relay runs exactly as
// long as MediaMTX takes the path for wanted. A relay never starts a process in place of its own (relay.ts): when it
// ends, it is stopped and its launcher's request ended, OBS reconnects, and the next launcher's relay starts. Each
// relay asks the studio API how to read the stream, as its device (`organisations.streams.connect`): the API chooses
// the delivery, and admits what the output may play (src/gateways/connect.ts); unless the stream's last relay left a
// read still good (`reads`), which the next starts with at once. Either relay passes the stream's tracks through as
// they are, with no offline segment of MediaMTX's behind them: one would have to declare exactly the tracks the camera
// sends, codec, sample rate and channels, and MediaMTX can't make one for many a camera's audio. What OBS shows while
// an input is down is the show's to decide.
//
// No relay changes the program MediaMTX's config: each publishes into the one input pattern. A relay ending is a gap
// in its input, so the relays' restarts for a renewed read are kept `RESTART_SPACING_MS` apart (`book`). A stream's
// relays share its folder, and with it their processes' pidfiles, so a stream's next relay starts only once its last
// has stopped: one still stopping would otherwise find the new one's process by its pidfile, and stop it.
//
// A studio API that doesn't serve `organisations.streams.connect` is older than this agent: no stream can be relayed
// until it is updated, so every hold is refused for `RETRY_MS` after it said so (each relay that asked logs why it
// failed), rather than asking again on every reader OBS sends.

/**
 * What the relays need: the studio API, as the device, the program MediaMTX, the Node it runs the launcher with, and a
 * folder of their own.
 */
export interface InputRelaysOptions {
  studio: Client;
  /** Which relays answer (relays.ts). */
  reach: RelayReach;
  program: ProgramMediamtx;
  /** The Node executable; whatever else it needs is in the program MediaMTX's environment, which it inherits. */
  node: string;
  directory: string;
}

/** What is relayed: each stream's path read now, as 1, the one launcher holding it. */
export interface InputsStatus {
  reading: Record<string, number>;
}

/** The CLIs the relays run: an installed moq CLI and MediaMTX. */
export interface RelayBinaries {
  moq: string;
  mediamtx: string;
}

/** A launcher's hold of a stream's path: its relay, until that ends or fails, and how to end the launcher. */
interface Held {
  relay: Relay | undefined;
  end: () => void;
}

/**
 * The streams OBS plays, relayed into the program MediaMTX while they are read, for the organisation `serve` names.
 * Its hold server listens on loopback from `serve` until `stop` or `dispose`.
 */
export class InputRelays {
  readonly status$ = new BehaviorSubject<InputsStatus>({ reading: {} });
  private readonly holds = new PathHolds((path, end) => this.hold(path, end));
  private readonly sizes = new DrawnSizes();
  /** Each path's hold, by the path. */
  private readonly held = new Map<string, Held>();
  /** The read each stream's last relay left, by the stream, for its next to start with while it is still good. */
  private readonly reads = new Map<string, Delivery>();
  /** When each stream's relay restarts next, as booked: kept `RESTART_SPACING_MS` apart. */
  private readonly restarts = new Map<string, number>();
  /** Each stream's relays stopping, by the stream, until they have: its next relay starts after. */
  private readonly stopping = new Map<string, Promise<void>>();
  /** Until when (epoch milliseconds) nothing is relayed, the studio API having said it is too old to ask. */
  private unsupportedUntil = 0;
  private binaries: RelayBinaries | undefined = undefined;
  private organisationId: string | undefined = undefined;

  constructor(private readonly options: InputRelaysOptions) {}

  /**
   * Relay the organisation's streams, by the CLIs installed at `binaries`: the hold server listening, the launcher
   * written, and the program MediaMTX told to run it.
   */
  async serve(organisationId: string, binaries: RelayBinaries): Promise<void> {
    if (this.organisationId !== undefined && this.organisationId !== organisationId) {
      this.releaseAll();
      this.reads.clear();
    }
    this.organisationId = organisationId;
    this.binaries = binaries;
    await this.sizes.listen();
    const launcher = join(this.options.directory, 'demand.mjs');
    const command = await this.holds.command(this.options.node, launcher);
    await this.options.program.setDemand(command);
  }

  /** Where OBS reads the stream, at the program MediaMTX. */
  url(streamId: string): string {
    return this.options.program.pathUrl(inputPath(streamId));
  }

  /**
   * How big each stream a show places is drawn, by its id, for the relays to send the rendition that suits; any other
   * stream is sent at its best. `undefined` when no show is followed.
   */
  draw(sizes: ReadonlyMap<string, DrawnSize> | undefined): void {
    this.sizes.draw(sizes);
  }

  /** Stop relaying anything, and stop listening. */
  async stop(): Promise<void> {
    this.releaseAll();
    await this.options.program.setDemand(undefined);
    await this.holds.close();
    await this.sizes.close();
  }

  dispose(): void {
    this.releaseAll();
    this.holds.dispose();
    this.sizes.dispose();
  }

  /**
   * A launcher's request: an input's path is relayed until it closes, by a relay of its own, once the stream's last has
   * stopped. A hold that comes while another holds the path takes over from it. Any other path is refused, and so is
   * every path while nothing is served or the studio API is too old to ask.
   */
  private hold(path: string, end: () => void): (() => void) | undefined {
    const streamId = inputOf(path);
    const { binaries, organisationId } = this;
    if (streamId === undefined || binaries === undefined || organisationId === undefined) return undefined;
    if (Date.now() < this.unsupportedUntil) return undefined;
    const { studio, reach, program, directory } = this.options;
    const book = (at: number) => this.book(streamId, at);
    const control = this.sizes.url(streamId);
    const options = { studio, reach, program, ...binaries, directory: join(directory, streamId), book, control };
    const relay = new Relay(options, { organisationId, streamId }, path);
    const held: Held = { relay, end };
    const before = this.held.get(path);
    this.held.set(path, held);
    if (before !== undefined) {
      this.stopRelay(streamId, before, before.relay?.latest ?? this.reads.get(streamId));
      before.end();
    }
    relay.store.on('ended', ({ read }) => this.ended(path, streamId, held, read));
    const seed = this.reads.get(streamId);
    const stopping = this.stopping.get(streamId);
    const started = stopping === undefined ? relay.start(seed) : stopping.then(() => relay.start(seed));
    // One that cannot start is let go of now. Its launcher is left to MediaMTX, which gives up on it once the reader
    // has waited `runOnDemandStartTimeout`, and OBS's next reader tries afresh.
    started.catch((error: Error) => {
      if (error instanceof StudioTooOldError) this.unsupported();
      this.reads.delete(streamId);
      if (held.relay === relay) this.stopRelay(streamId, held, undefined);
      this.report();
    });
    this.report();
    return () => this.release(path, streamId, held);
  }

  /** The launcher's request closed: its relay stops, leaving its read for the next. */
  private release(path: string, streamId: string, held: Held): void {
    if (this.held.get(path) !== held) return;
    this.held.delete(path);
    const read = held.relay?.latest;
    this.stopRelay(streamId, held, read);
    this.restarts.delete(streamId);
    this.report();
  }

  /**
   * The hold's relay ended (relay.ts): it stops, leaving `read` for the next, and then the launcher is ended, for
   * MediaMTX to run the next once OBS reads the path again.
   */
  private ended(path: string, streamId: string, held: Held, read: Delivery | undefined): void {
    if (this.held.get(path) !== held) return;
    this.held.delete(path);
    const stopped = this.stopRelay(streamId, held, read);
    void stopped.then(() => held.end());
    this.report();
  }

  /** The studio API is too old to say how to read a stream: nothing is asked of it for a while. */
  private unsupported(): void {
    this.unsupportedUntil = Date.now() + RETRY_MS;
  }

  /**
   * When the stream's relay may restart, wanted at `at`: the soonest from then at least `RESTART_SPACING_MS` from every
   * other relay's booked restart. Restarts long past are forgotten.
   */
  private book(streamId: string, at: number): number {
    this.restarts.delete(streamId);
    for (const [other, booked] of this.restarts) if (booked < at - RESTART_SPACING_MS) this.restarts.delete(other);
    const slot = spacedFrom([...this.restarts.values()], at, RESTART_SPACING_MS);
    this.restarts.set(streamId, slot);
    return slot;
  }

  /**
   * The hold's relay stopped, if it has one, with `read` left for the stream's next relay (or none). Resolves once
   * every relay of the stream stopping has.
   */
  private stopRelay(streamId: string, held: Held, read: Delivery | undefined): Promise<void> {
    const { relay } = held;
    held.relay = undefined;
    this.remember(streamId, read);
    if (relay === undefined) return this.stopping.get(streamId) ?? Promise.resolve();
    return this.stopped(streamId, relay.stop());
  }

  /** Keep `read` for the stream's next relay; forget reads no longer good for any. */
  private remember(streamId: string, read: Delivery | undefined): void {
    if (read === undefined) this.reads.delete(streamId);
    else this.reads.set(streamId, read);
    const now = Date.now();
    for (const [other, kept] of this.reads) if (!stillGood(kept, now)) this.reads.delete(other);
  }

  /** The stream's relays stopping, `stopped` among them, until all have: forgotten once they have. */
  private stopped(streamId: string, stopped: Promise<void>): Promise<void> {
    const earlier = this.stopping.get(streamId);
    const all = Promise.all([earlier, stopped]).then(
      () => undefined,
      () => undefined
    );
    this.stopping.set(streamId, all);
    void all.then(() => {
      if (this.stopping.get(streamId) === all) this.stopping.delete(streamId);
    });
    return all;
  }

  /** Every relay stopped; the launchers are left to MediaMTX. */
  private releaseAll(): void {
    for (const [path, held] of this.held) {
      const streamId = inputOf(path);
      if (streamId !== undefined) this.stopRelay(streamId, held, held.relay?.latest);
    }
    this.held.clear();
    this.restarts.clear();
    this.report();
  }

  private report(): void {
    const reading: Record<string, number> = {};
    for (const [path, held] of this.held) if (held.relay !== undefined) reading[path] = 1;
    this.status$.next({ reading });
  }
}

/** The soonest time from `at` at least `spacing` from every one of `booked`. */
export function spacedFrom(booked: number[], at: number, spacing: number): number {
  let slot = at;
  for (const other of [...booked].sort((a, b) => a - b)) if (Math.abs(other - slot) < spacing) slot = other + spacing;
  return slot;
}
