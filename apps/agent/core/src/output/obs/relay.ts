import { AGENT_PLAYS, AGENT_PULLS, mediamtxUrlOf, withoutSecured } from '@conservationtv/protocols';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AttachedProcess, type ProcessStatus, type Run } from '@conservationtv/converge/process';
import { type Client, HttpError, OperationVersionUnavailableError } from '@conservationtv/studio-sdk';
import { getLogger } from '@logtape/logtape';
import { createStore, type EnqueueObject, type ExtractEvents, type Store } from '@xstate/store';
import {
  MOQ_EXPORT_LATE,
  MOQ_EXPORT_UNCLOCKED,
  type MoqExportPacing,
  moqExportArgs,
  moqSocketsEnv,
  sourceBroadcast
} from '../../binaries/moq.ts';
import { type PeerReach, readerPeers, relayAt } from '../../gateway/streams/peers.ts';
import {
  type MoqSockets,
  type MoqStatus,
  type PushSocket,
  type RelayEntry,
  statusRelay
} from '../../gateway/streams/sockets.ts';
import type { RelayReach } from '../../relays.ts';
import { expiryOf, relayDial, withToken } from '../../studio.ts';
import { Alarms, realTime, type Time } from '../../time.ts';
import type { ProgramMediamtx } from './program.ts';
import { Redactor } from '../../gateway/streams/redact.ts';
import { PULL_SOURCE_VARIABLE, pullYaml } from './pull.ts';

// One stream relayed into its input path of the program MediaMTX (`inputs/<stream>`, program.ts), by whatever
// delivers it, for as long as one demand launcher of MediaMTX's holds the path (inputs.ts). The studio API says how to
// read the stream
// (`organisations.streams.connect`), asked as the agent's device with every protocol the agent can play, in its order
// of preference; the relay plays what it answers into the same path, so OBS's input never changes, even when the
// delivery does:
//
//   moq          `moq export rtmp`, pushing the broadcast into the path (MoQ: conservation.tv), holding the two relays
//                the agent sends on the stream's relays socket, with its token (gateway/streams/sockets.ts): the one
//                it reads from, and a standby that resumes the read the moment that one goes (peers.ts).
//   rtsps rtmps  a MediaMTX of the relay's own pulling the URL, forwarding it into the path (pull.ts): a MediaMTX
//   rtsp  rtmp   gateway, on the agent's network or the internet. Secure first; a gateway without TLS has no
//                secure servers, which the API cannot tell before choosing, so `gateway_unavailable` asks again
//                for the plain ones.
//   srt          the same pull, of a hosted relay's playback URL (an IRLrelays relay), which carries what admits it
//                and never expires. A relay published by RTMP is read by RTMP, the same way: `rtmp` above, with no
//                token.
//
// A relay runs one process, and never starts another in its place: MediaMTX ends a path's demand launcher as soon as
// what publishes into the path goes, and runs it again only when a reader comes to a path nothing publishes. A process
// restarted behind its back would publish before OBS came back, OBS's reader would find the path published, no
// launcher would run for it, and the agent would take the input for unread. So whenever the process is to go (a read
// it can't carry on with, its relay down), the relay ends, emitting `ended`: inputs.ts stops it and ends the launcher,
// MediaMTX ends OBS's reader, OBS reconnects after its reconnect delay (1 s, ctv-stream.ts), and the next launcher's
// relay starts with the latest read. A process that dies, or a pull whose source drops (its forward into the path goes
// with it, checked against MediaMTX v1.21.2), ends the launcher the same way. Each process is the agent's child
// (converge's AttachedProcess), so it goes with the agent.
//
// Every read is renewed `RENEW_BEFORE_MS` before it expires, or at once when the relay refuses it as expired (the
// process says so on its status socket), and what the relay does with the new one depends on what it reads by:
//
//   - MoQ of the same exposure and broadcast, with its token beside the URL, reads on, from the same relay or another:
//     the relays are sent on the process's relays socket, and `moq` presents a new token in band on its live session
//     (moq-lite-07 AUTH), or moves to a relay it is sent, so nothing on air notices the renewal or the move. A relay
//     going down, or coming back, sends the pair again with another standby; the relay read from stays at cost 1 while
//     it is down (peers.ts). Only a read held alone, its token in its URL, is moved off a relay that is down.
//   - A pull of the same URL reads on: a gateway checks a token only as a reader connects, so the pull reads on past
//     its token's expiry. The one thing an old token can't do is reconnect, and a pull whose source drops ends its
//     launcher: the next starts with the latest read.
//   - Another delivery (another exposure, protocol or URL, or a MoQ relay that reads its token from the URL's path,
//     which gives another URL with every renewal and is held alone): the relay ends at once, to be started again with the new read. That is a gap on air.
//     Starting the new one before stopping the old would not narrow it: MediaMTX ends every reader of a path when its
//     publisher is replaced, and `moq` was publishing into MediaMTX about 0.1 s after it started, checked by hand
//     against a local relay.
//
// The relay's state is one store; everything that changes it is an event, saying when it happened. Asking the API and
// starting the process are effects; their outcomes come back as events numbered by the ask (`asks`) or the run
// (`runs`) they are about, so a stale one is dropped. Its timers are read off its state (`alarmsOf`).
//
//   ask      idle ─ started ─▶ asking(seq) ─ answered ─▶ holding(until) ─ until passes, or expired ─▶ asking
//                 │              │                                                                    ▲
//                 │              └─ unanswered ─▶ waiting(until) ─────────────────────────────────────┘
//                 └─ started with a read still good ─▶ holding(until)
//
//   run      idle ─ the first read ─▶ starting(seq) ─ ran ─▶ running(seq)
//
//   ended    once running, an answer it can't carry on with ends it; one it can is sent on its relays socket, as is a
//            read held alone moved off a relay that is down
//
//   ended, or stopped, from any: ask stopped; the shell stops the process
//
// A start that fails (no read, or nothing published in time) is emitted as `failed`: the relay is let go of, and its
// launcher ended, for MediaMTX to run again while OBS still wants the stream. Two fall back instead:
//
//   - A read of `moq transcode`'s broadcast (`<broadcast>/transcode.hang`, made sizes) that does not publish within
//     `TRANSCODE_READY_MS`, or exits before it does, as when no transcoder runs: the same read starts again on the
//     publisher's broadcast the transcoder reads (`sourceBroadcast`), saying so. Only that run falls back: the read
//     kept for the next relay is the transcoder's, which a fresh start, or another delivery, tries again.
//   - A read paced from capture whose frames keep missing the programme's deadline once it has joined (`LateDrops`:
//     its latency and the cameras' clock skew past `PROGRAMME_DELAY`), which would leave its input black: it ends,
//     saying so, for the next relay to start it paced from its arrival (`ARRIVAL_PACING`), out of step with the
//     aligned inputs but on air. Renewals of the same delivery keep that; another delivery is paced from capture again.

const logger = getLogger(['agent', 'obs', 'inputs']);

/**
 * How long before a read expires to ask for the next, and the soonest to ask again after a failure: a MoQ read's
 * renewal is presented in band, so this need only leave room for a failed ask to be tried again.
 */
export const RENEW_BEFORE_MS = 3 * 60_000;
export const RETRY_MS = 60_000;
/** How long a relay's process may take to publish into its path once started. */
const READY_TIMEOUT_MS = 30_000;
/** How long MediaMTX may take to let go of a stopped process's push. */
const VACATE_MS = 2_000;

/**
 * How every MoQ input of the programme is paced into its path: the same distance behind its capture (`--delay-from
 * capture`, on the clock its broadcast advertises), so pictures and sound from different cameras line up in OBS
 * whatever their paths' latencies. This is the programme's glass-to-OBS latency, and must exceed the slowest input's
 * real latency: a frame whose capture is further behind than this is dropped as late. Every input takes the same,
 * since one counted from capture and another from arrival with a different delay would be the difference apart. A
 * broadcast that advertises no clock is counted from its arrival instead, by `moq` itself, which warns (and the relay
 * says, once, that the input is not aligned): it then runs behind the aligned ones by its own latency, as every input
 * did before. A pulled input (RTSP, RTMP, SRT) is not paced at all.
 */
export const PROGRAMME_DELAY = '800ms';
export const PROGRAMME_PACING: MoqExportPacing = { delay: PROGRAMME_DELAY, delayFrom: 'capture' };

/**
 * How an input whose frames keep missing the programme's deadline is paced instead: from its arrival, by a jitter
 * buffer's worth, as every input was before capture pacing. It runs behind the aligned inputs by its own latency.
 */
export const ARRIVAL_PACING: MoqExportPacing = { delay: '300ms' };

/** How long a read of `moq transcode`'s broadcast may take to publish before its publisher's is read instead. */
export const TRANSCODE_READY_MS = 5_000;

/** How long after it starts `moq` may drop frames as late, while each track joins (its first audio, say). */
export const LATE_GRACE_MS = 5_000;
/** How many frames dropped as late within `LATE_WINDOW_MS`, once joined, take an input to be out of its deadline. */
export const LATE_DROPS = 15;
export const LATE_WINDOW_MS = 5_000;

/**
 * Counts the frames `moq export` drops as late (`MOQ_EXPORT_LATE`), from when it started: those while it joins are
 * forgiven (`LATE_GRACE_MS`); `LATE_DROPS` within `LATE_WINDOW_MS` after that are sustained, and said once.
 */
export class LateDrops {
  private readonly heard: number[] = [];
  private said = false;

  constructor(private readonly startedAt: number) {}

  /** A frame dropped as late at `at` (epoch milliseconds): whether that makes the drops sustained, the first time. */
  dropped(at: number): boolean {
    if (this.said || at < this.startedAt + LATE_GRACE_MS) return false;
    this.heard.push(at);
    while (this.heard.length > 0 && (this.heard[0] ?? at) <= at - LATE_WINDOW_MS) this.heard.shift();
    if (this.heard.length < LATE_DROPS) return false;
    this.said = true;
    return true;
  }
}

/** The protocols a MediaMTX of the relay's own pulls, in the order every agent's is (`@conservationtv/protocols`). */
const PULLED_PROTOCOLS = AGENT_PULLS;
type PulledProtocol = (typeof PULLED_PROTOCOLS)[number];

/**
 * Every protocol the relay plays, in its order of preference; and the same without those that need the gateway's
 * certificate (RTSPS, RTMPS), to fall back on.
 */
const PROTOCOLS = AGENT_PLAYS;
const PLAIN_PROTOCOLS = withoutSecured(PROTOCOLS);

/**
 * A read of the stream by MoQ: the relay URL, the token that admits it there, and the broadcast; and the same URL at
 * each other relay that admits the token, in the order to try them when the one read from stops answering. A relay
 * that reads its token from the URL's path has it in the URL, and none beside it.
 */
interface MoqRead {
  protocol: 'moq';
  url: string;
  token?: string;
  broadcast: string;
  fallbacks: string[];
  /** Paced from its arrival (`ARRIVAL_PACING`), its frames having kept missing the programme's deadline. */
  arrival?: true;
  /** Read from the publisher's broadcast `moq transcode` reads (`sourceBroadcast`), the transcoder's not publishing. */
  fellBack?: true;
}

/** The broadcast a MoQ read's process reads: its own, or, fallen back, the one `moq transcode` makes it from. */
export function readBroadcast(read: MoqRead): string {
  return read.fellBack === true ? sourceBroadcast(read.broadcast) : read.broadcast;
}

/** How a MoQ read's process is paced into its path. */
export function pacingOf(read: MoqRead): MoqExportPacing {
  return read.arrival === true ? ARRIVAL_PACING : PROGRAMME_PACING;
}

/** A read with nothing to fall back to: `moq transcode`'s broadcast, not yet fallen back from. */
function fallsBack(read: Delivery): read is Delivery & MoqRead {
  return read.protocol === 'moq' && read.fellBack !== true && sourceBroadcast(read.broadcast) !== read.broadcast;
}

/** A read pulled by URL: the gateway's URL, carrying its token as `?jwt=`. */
interface PulledRead {
  protocol: PulledProtocol;
  url: string;
}

/**
 * A read of the stream, as `organisations.streams.connect` answered it: through which exposure, how, and until when
 * (epoch milliseconds; never, when the API doesn't say). Its URL or its token admits it: neither is ever logged.
 */
export type Delivery = (MoqRead | PulledRead) & Delivered;

/** Which exposure a read is of, and until when it admits (epoch milliseconds; never, when the API doesn't say). */
interface Delivered {
  exposureId: string;
  expiresAt: number;
}

/** A URL without its token. */
function withoutToken(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.delete('jwt');
  return parsed.href;
}

/**
 * Whether a process reading `running` reads on as well with `latest` as what it would be started with: MoQ of the same
 * exposure and broadcast, whose relays and token are sent on its relays socket, the token presented in band and a
 * relay moved to dialed beside the one it reads from; or a pull of the same URL from the same exposure by the same
 * protocol, whose token was only checked as it connected. A MoQ read whose token is in its URL (none beside it) reads
 * on only from the same URL: it is held alone, and another URL is another credential.
 */
export function carriesOn(running: Delivery, latest: Delivery): boolean {
  if (running.exposureId !== latest.exposureId) return false;
  if (running.protocol === 'moq') {
    // Another protocol or broadcast is another process; a token beside the URL lets the relays change under it.
    if (latest.protocol !== 'moq' || running.broadcast !== latest.broadcast) return false;
    const apart = running.token !== undefined && latest.token !== undefined;
    return apart || running.url === latest.url;
  }
  return running.protocol === latest.protocol && withoutToken(running.url) === withoutToken(latest.url);
}

/** Whether `read` may start a relay at `at`, rather than one asked for afresh: not yet due to be renewed. */
export function stillGood(read: Delivery, at: number): boolean {
  return read.expiresAt - RENEW_BEFORE_MS > at;
}

interface AskIdle {
  status: 'idle';
}

interface Asking {
  status: 'asking';
  seq: number;
}

/** Holding the latest read until it is time to renew it, or waiting to ask again after a failure. */
interface AskWaiting {
  status: 'holding' | 'waiting';
  /** Epoch milliseconds. */
  until: number;
}

/** Asking nothing more: the relay stopped, ended or failed. */
interface AskStopped {
  status: 'stopped';
}

type Ask = AskIdle | Asking | AskWaiting | AskStopped;

interface RunIdle {
  status: 'idle';
}

/** The process, starting or publishing into the path, and the read it was started with. */
interface RunActive {
  status: 'starting' | 'running';
  seq: number;
  delivery: Delivery;
}

type RunState = RunIdle | RunActive;

export interface RelayContext {
  streamId: string;
  asks: number;
  runs: number;
  ask: Ask;
  /** The latest read: as the API answered it, moved on from a relay that is down, or the one started with. */
  latest: Delivery | undefined;
  run: RunState;
  /** Whether the process ever ran: until it has, a failure is the relay's failure to start. */
  ran: boolean;
}

interface AtEvent {
  /** Epoch milliseconds. */
  at: number;
}

interface StartedEvent extends AtEvent {
  /** A read to start with if it is still good (`stillGood`), rather than asking: the last relay's. */
  seed?: Delivery;
}

interface SeqEvent extends AtEvent {
  seq: number;
}

interface AnsweredEvent extends SeqEvent {
  delivery: Delivery;
}

interface FailedEvent extends SeqEvent {
  error: Error;
}

interface LostEvent extends AtEvent {
  url: string;
}

export type RelayEvents = {
  /** Relay the stream: start with the seed, or ask how to read it. */
  started: StartedEvent;
  /** Relay nothing more, for good. */
  stopped: AtEvent;
  /** The API answered ask `seq`. */
  answered: AnsweredEvent;
  /** Ask `seq` failed. */
  unanswered: FailedEvent;
  /** It is time to ask again: to renew, or after a failure. */
  askDue: AtEvent;
  /** The relay refused the read's token as expired: it is renewed at once, however long it was held for. */
  expired: AtEvent;
  /** Run `seq` publishes into the path. */
  ran: SeqEvent;
  /** Run `seq` couldn't be started, or exited after it had. */
  runFailed: FailedEvent;
  /** Run `seq`'s frames keep missing the programme's deadline, now it has joined (`LateDrops`). */
  late: SeqEvent;
  /** The relay the latest read is from, at `url`, stopped answering. */
  relayLost: LostEvent;
};

interface FailureEvent {
  error: Error;
}

interface EndedEvent {
  /** The read for the stream's next relay to start with, or `undefined` for it to ask afresh. */
  read: Delivery | undefined;
}

export type RelayEmitted = {
  /** The relay could not start: none of it runs. */
  failed: FailureEvent;
  /** What ran is to go, and the relay with it: the stream's next relay is to start in its place. */
  ended: EndedEvent;
};

export type RelayStore = Store<RelayContext, RelayEvents, ExtractEvents<RelayEmitted>>;

type Enqueue = EnqueueObject<RelayContext, ExtractEvents<RelayEmitted>, RelayEvents>;

/** What the relay's effects reach. */
export interface RelayIO {
  time: Time;
  /** How to read the stream now. */
  ask: () => Promise<Delivery>;
  /** The process reading `delivery` into the path, number `seq`: resolves once it publishes there. */
  run: (seq: number, delivery: Delivery) => Promise<void>;
}

type AlarmName = 'ask';

/** What the store is to be woken for, and when (epoch milliseconds). */
export function alarmsOf(context: RelayContext): Map<AlarmName, number> {
  const alarms = new Map<AlarmName, number>();
  const { ask } = context;
  if ((ask.status === 'holding' || ask.status === 'waiting') && Number.isFinite(ask.until))
    alarms.set('ask', ask.until);
  return alarms;
}

/** The relay's store, its effects reaching what `io` does. */
export function relayStore(streamId: string, io: RelayIO): RelayStore {
  const { time } = io;

  function ask(context: RelayContext, enq: Enqueue): RelayContext {
    const seq = context.asks + 1;
    enq.effect(({ trigger }) => {
      io.ask().then(
        delivery => trigger.answered({ seq, delivery, at: time.now() }),
        (error: Error) => trigger.unanswered({ seq, error, at: time.now() })
      );
    });
    return { ...context, asks: seq, ask: { status: 'asking', seq } };
  }

  /**
   * The read held until it is due to be renewed, or for at least `RETRY_MS`; paced from its arrival still, if the one
   * held before it was and it carries on from that one.
   */
  function holding(context: RelayContext, delivery: Delivery, at: number): RelayContext {
    const until = Math.max(delivery.expiresAt - RENEW_BEFORE_MS, at + RETRY_MS);
    const { latest } = context;
    const arrival = latest?.protocol === 'moq' && latest.arrival === true && carriesOn(latest, delivery);
    const held = arrival && delivery.protocol === 'moq' ? { ...delivery, arrival: true as const } : delivery;
    return { ...context, latest: held, ask: { status: 'holding', until } };
  }

  function start(context: RelayContext, delivery: Delivery, enq: Enqueue): RelayContext {
    const seq = context.runs + 1;
    const { exposureId, protocol } = delivery;
    enq.effect(({ trigger }) => {
      logger.info('Stream {streamId} is read from exposure {exposureId} by {protocol}', {
        streamId,
        exposureId,
        protocol
      });
      io.run(seq, delivery).then(
        () => trigger.ran({ seq, at: time.now() }),
        (error: Error) => trigger.runFailed({ seq, error, at: time.now() })
      );
    });
    return { ...context, runs: seq, run: { status: 'starting', seq, delivery } };
  }

  /** The relay asks nothing more, and the shell stops its process. */
  function finished(context: RelayContext): RelayContext {
    return { ...context, ask: { status: 'stopped' }, run: { status: 'idle' } };
  }

  /** What ran goes, for the stream's next relay to start with `read`. */
  function end(context: RelayContext, read: Delivery | undefined, enq: Enqueue): RelayContext {
    enq.emit.ended({ read });
    return finished(context);
  }

  /**
   * What the running process does about the latest read: carry on (the shell sends a renewed MoQ token on its relays
   * socket); or go at once, for the next relay to start with it.
   */
  function settle(context: RelayContext, enq: Enqueue): RelayContext {
    const { run, latest } = context;
    if (run.status !== 'running' || latest === undefined) return context;
    if (carriesOn(run.delivery, latest)) return context;
    enq.effect(() => logger.info('Stream {streamId} is started again with its new read', { streamId }));
    return end(context, latest, enq);
  }

  return createStore<RelayContext, RelayEvents, RelayEmitted>({
    context: {
      streamId,
      asks: 0,
      runs: 0,
      ask: { status: 'idle' },
      latest: undefined,
      run: { status: 'idle' },
      ran: false
    },
    on: {
      started: (context, event, enq) => {
        if (context.ask.status !== 'idle') return context;
        const { seed, at } = event;
        // A seed too old to start with is still the read before the one asked for: one paced from arrival stays so.
        if (seed === undefined || !stillGood(seed, at)) return ask({ ...context, latest: seed }, enq);
        return start(holding(context, seed, at), seed, enq);
      },
      // The shell stops the process (`Relay.stop`): a run starting meanwhile is aborted.
      stopped: context => finished(context),
      answered: (context, event, enq) => {
        const { ask: asked, run } = context;
        if (asked.status !== 'asking' || asked.seq !== event.seq) return context;
        const { delivery, at } = event;
        const next = holding(context, delivery, at);
        if (run.status === 'idle') return start(next, delivery, enq);
        // A run still starting settles once it runs.
        return settle(next, enq);
      },
      // A first ask failing, with nothing run yet, is the relay's failure; any other is asked again later.
      unanswered: (context, event, enq) => {
        const { ask: asked } = context;
        if (asked.status !== 'asking' || asked.seq !== event.seq) return context;
        const { error, at } = event;
        enq.effect(() => logger.error('Stream {streamId} cannot be relayed: {error}', { streamId, error }));
        if (context.run.status === 'idle') {
          enq.emit.failed({ error });
          return finished(context);
        }
        return { ...context, ask: { status: 'waiting', until: at + RETRY_MS } };
      },
      askDue: (context, event, enq) => {
        const { ask: asked } = context;
        if (asked.status !== 'holding' && asked.status !== 'waiting') return context;
        if (asked.until > event.at) return context;
        return ask(context, enq);
      },
      // Renewing ahead of time did not reach the relay in time (a clock off, the API slow): ask now, unless asking.
      expired: (context, _event, enq) => {
        const { ask: asked } = context;
        if (asked.status !== 'holding' && asked.status !== 'waiting') return context;
        return ask(context, enq);
      },
      ran: (context, event, enq) => {
        const { run } = context;
        if (run.status !== 'starting' || run.seq !== event.seq) return context;
        return settle({ ...context, ran: true, run: { ...run, status: 'running' } }, enq);
      },
      // Failing to start is the relay's failure, unless it read the transcoder's broadcast, when the publisher's is read
      // instead; exiting once it had run, its end: the next relay asks afresh, in case the read is what failed.
      runFailed: (context, event, enq) => {
        const { run } = context;
        if (run.status === 'idle' || run.seq !== event.seq) return context;
        const { error } = event;
        if (!context.ran && fallsBack(run.delivery)) {
          const { broadcast } = run.delivery;
          const source = sourceBroadcast(broadcast);
          enq.effect(() =>
            logger.warn(
              "Stream {streamId}'s made sizes ({broadcast}) did not publish ({error}): reading {source} instead",
              { streamId, broadcast, source, error }
            )
          );
          return start(context, { ...run.delivery, fellBack: true }, enq);
        }
        enq.effect(() => logger.error('Stream {streamId} cannot be relayed: {error}', { streamId, error }));
        if (!context.ran) {
          enq.emit.failed({ error });
          return finished(context);
        }
        return end(context, undefined, enq);
      },
      // Its frames keep missing the programme's deadline: it ends, for the next relay to start it paced from arrival.
      late: (context, event, enq) => {
        const { run, latest } = context;
        if (run.status !== 'running' || run.seq !== event.seq || run.delivery.protocol !== 'moq') return context;
        if (run.delivery.arrival === true) return context;
        const carried = latest !== undefined && carriesOn(run.delivery, latest) ? latest : run.delivery;
        if (carried.protocol !== 'moq') return context;
        enq.effect(() =>
          logger.warn(
            'Stream {streamId} keeps missing the programme delay of {delay} (its latency and clock skew are past it), so it is started again paced from its arrival, out of step with the others',
            { streamId, delay: PROGRAMME_DELAY }
          )
        );
        // The transcoder's broadcast is tried again by the next relay, as on any fresh start.
        const { fellBack: _fellBack, ...read } = carried;
        return end(context, { ...read, arrival: true }, enq);
      },
      // The relay read from is down: the read moves to the next that admits its token. What runs reads on from there
      // (its standby already holds it, and the pair is sent again); one held alone, its token in its URL, goes at
      // once, for the next relay to start with it there, since the input is dark anyway. With no other relay it reads
      // on, for when this one is back. One still starting settles once it runs.
      relayLost: (context, event, enq) => {
        const { latest } = context;
        if (context.ask.status === 'stopped') return context;
        if (latest?.protocol !== 'moq' || latest.url !== event.url) return context;
        const [next, ...rest] = latest.fallbacks;
        if (next === undefined) return context;
        const moved: Delivery = { ...latest, url: next, fallbacks: [...rest, latest.url] };
        enq.effect(() => logger.warn('Stream {streamId} is read from another relay: its own is down', { streamId }));
        return settle({ ...context, latest: moved }, enq);
      }
    }
  });
}

/**
 * The relays a running `moq` holds: the latest read's pair (`readerPeers`), with its token, while the process carries on
 * with it (a renewal, a relay moved to); the pair of the read it was started with otherwise, until it goes. None while
 * nothing reads by MoQ.
 */
export function heldRelays(context: RelayContext, reach: PeerReach): RelayEntry[] | undefined {
  const { run, latest } = context;
  if (run.status === 'idle' || run.delivery.protocol !== 'moq') return undefined;
  const read = latest !== undefined && carriesOn(run.delivery, latest) ? latest : run.delivery;
  return read.protocol === 'moq' ? readerPeers(read, reach) : undefined;
}

/**
 * Keeps `socket` sending the relays the relay's running `moq` holds (`heldRelays`): as its read is renewed or moved, and
 * as relays go down or come back, so its standby is one that answers. The socket sends only a change. Until the
 * returned function is called.
 */
export function followRelays(
  store: RelayStore,
  reach: PeerReach & Pick<RelayReach, 'onChange'>,
  socket: Pick<PushSocket<RelayEntry[]>, 'set'>
): () => void {
  const send = () => {
    const held = heldRelays(store.getSnapshot().context, reach);
    if (held !== undefined) socket.set(held);
  };
  const subscription = store.subscribe(send);
  const forget = reach.onChange(send);
  return () => {
    subscription.unsubscribe();
    forget();
  };
}

/** A stream, as its read is asked for. */
export interface RelayedStream {
  organisationId: string;
  streamId: string;
}

/** What a relay needs: the studio API, the program MediaMTX, the CLIs it runs, and a folder of its own. */
export interface RelayOptions {
  studio: Client;
  program: ProgramMediamtx;
  /** The installed moq CLI and MediaMTX. */
  moq: string;
  mediamtx: string;
  /** The relay's own folder: each process's pid and log, and the pull's config. */
  directory: string;
  /** The sockets `moq` holds its relay on and says how its session is doing on, by the stream (sockets.ts). */
  sockets: MoqSockets;
  /** Where a MoQ read hears how big the stream is drawn, to send the rendition that suits (drawn-sizes.ts). */
  selection: string;
  /** Which relays answer: a MoQ read is from one that does (relays.ts). */
  reach: RelayReach;
  time?: Time;
}

/**
 * One stream's relay into its path of the program MediaMTX: the shell around its store, running its effects with a
 * real process, and keeping its timers to what its state wants.
 */
export class Relay {
  readonly store: RelayStore;
  private readonly time: Time;
  private readonly stopping = new AbortController();
  private readonly moq: AttachedProcess;
  private readonly pull: AttachedProcess;
  private readonly path: string;
  private readonly config: string;
  /** Stops hearing which relays answer, and whether a process exited. */
  private readonly unwatch: () => void;
  /** The relays held asked, as one string, and what lets them go. */
  private heldKey = '';
  private release: () => void = () => undefined;

  constructor(
    private readonly options: RelayOptions,
    private readonly stream: RelayedStream,
    path: string
  ) {
    const { program, directory } = options;
    this.time = options.time ?? realTime;
    this.path = path;
    this.config = join(directory, 'pull.yml');
    // Ready once MediaMTX has the push: before it starts, nothing publishes there, so nothing else is taken for it.
    const probe = (signal: AbortSignal) => program.publishing(path, signal);
    this.moq = new AttachedProcess(directory, { name: 'moq', probe, readyTimeoutMs: READY_TIMEOUT_MS });
    this.pull = new AttachedProcess(directory, { name: 'mediamtx', probe, readyTimeoutMs: READY_TIMEOUT_MS });
    const store = relayStore(stream.streamId, {
      time: this.time,
      ask: () => readDelivery(options.studio, options.reach, stream),
      run: (seq, delivery) => this.run(seq, delivery)
    });
    const wanted = () => {
      const snapshot = store.getSnapshot();
      return alarmsOf(snapshot.context);
    };
    const alarms = new Alarms<AlarmName>(this.time, wanted, (_name, at) => store.trigger.askDue({ at }));
    store.subscribe(() => alarms.sync());
    this.store = store;
    options.sockets.status(stream.streamId, status => this.heard(status));
    const reach = options.reach.onChange(() => this.leaveLostRelay());
    const following = followRelays(store, options.reach, options.sockets.relays(stream.streamId));
    const exits = [this.moq, this.pull].map(process => process.status$.subscribe(status => this.exited(status)));
    this.unwatch = () => {
      reach();
      following();
      for (const exit of exits) exit.unsubscribe();
    };
    store.subscribe(() => this.holdRelays());
  }

  /** What `moq` says of its session: a refusal as expired renews the read at once. */
  private heard(status: MoqStatus): void {
    const { streamId } = this.stream;
    if (status.state === 'refused' && status.kind === 'expired') {
      this.store.trigger.expired({ at: this.time.now() });
      return;
    }
    if (status.state === 'refused') {
      const relay = statusRelay(status);
      logger.error('{relay} refused stream {streamId}: {kind}', { relay, streamId, kind: status.kind });
    }
  }

  /** The latest read, for the stream's next relay to start with. */
  get latest(): Delivery | undefined {
    const snapshot = this.store.getSnapshot();
    return snapshot.context.latest;
  }

  /**
   * A process that exited once it had run: the relay ends, before converge's AttachedProcess starts it again behind
   * MediaMTX's back (see the top of this file).
   */
  private exited(status: ProcessStatus): void {
    if (status.state !== 'crashed') return;
    const snapshot = this.store.getSnapshot();
    const { run } = snapshot.context;
    if (run.status !== 'running') return;
    const error = new Error(`its process ${status.lastError ?? 'exited'}`);
    this.store.trigger.runFailed({ seq: run.seq, error, at: this.time.now() });
  }

  /**
   * Keep the relays the latest read names asked for as long as it is the latest: a read lasts far longer than a relay
   * stays asked after being chosen from, and nothing else on the agent need be asking the same ones.
   */
  private holdRelays(): void {
    const { latest } = this.store.getSnapshot().context;
    const relays = latest?.protocol === 'moq' ? [latest.url, ...latest.fallbacks].map(relayAt).sort() : [];
    const key = relays.join(' ');
    if (key === this.heldKey) return;
    this.release();
    this.heldKey = key;
    this.release = this.options.reach.hold(relays);
  }

  /**
   * While the relay the latest read is from is down, move the read on, to each of its others in turn, until it is on
   * one that answers or has tried them all. Only for a read held alone (its token in its URL): a read held with a
   * standby stays on the relay it was placed on, at cost 1, while its standby carries it (gateway/streams/peers.ts),
   * so the surviving link is never re-priced.
   */
  private leaveLostRelay(): void {
    const { reach } = this.options;
    for (let tried = 0; ; tried += 1) {
      // The latest read, as the store has it now: moved on by the last turn's event, if it moved.
      const snapshot = this.store.getSnapshot();
      const { latest } = snapshot.context;
      if (latest?.protocol !== 'moq' || latest.token !== undefined || tried >= latest.fallbacks.length) return;
      if (!reach.down(relayAt(latest.url))) return;
      this.store.trigger.relayLost({ url: latest.url, at: this.time.now() });
    }
  }

  /**
   * Relay the stream, starting with `seed` if it is still good: rejects if no read can be had, or nothing it starts
   * publishes in time.
   */
  start(seed?: Delivery): Promise<void> {
    const done = new Promise<void>((resolve, reject) => {
      const failed = this.store.on('failed', ({ error }) => {
        failed.unsubscribe();
        watching.unsubscribe();
        reject(error);
      });
      const watching = this.store.subscribe(snapshot => {
        if (!snapshot.context.ran) return;
        failed.unsubscribe();
        watching.unsubscribe();
        resolve();
      });
    });
    const at = this.time.now();
    this.store.trigger.started({ at, seed });
    return done;
  }

  /** Stop the process, and the path's report. Resolves once it has stopped: see `stopping` in inputs.ts. */
  async stop(): Promise<void> {
    const at = this.time.now();
    this.store.trigger.stopped({ at });
    this.stopping.abort();
    this.unwatch();
    this.release();
    this.options.program.removeInput(this.path);
    await Promise.all([this.moq.stop(), this.pull.stop()]);
  }

  /**
   * The process for `delivery`, once MediaMTX is seen to have let go of the push of the stream's relay before, since a
   * process is refused while something else publishes into its path.
   */
  private async run(seq: number, delivery: Delivery): Promise<void> {
    const { program } = this.options;
    program.setInput(this.path);
    const process = delivery.protocol === 'moq' ? this.moq : this.pull;
    await this.vacated();
    if (delivery.protocol !== 'moq') {
      const yaml = await pullYaml(program.pathUrl(this.path));
      await mkdir(this.options.directory, { recursive: true });
      await writeFile(this.config, yaml);
    }
    // The transcoder's broadcast has a short while to publish, for its publisher's to be read instead (`runFailed`).
    const window = fallsBack(delivery) ? AbortSignal.timeout(TRANSCODE_READY_MS) : undefined;
    const signal = window === undefined ? this.stopping.signal : AbortSignal.any([this.stopping.signal, window]);
    try {
      await process.ensure(this.processRun(seq, delivery), signal);
    } catch (error) {
      if (window?.aborted !== true || this.stopping.signal.aborted) throw error;
      throw new Error(`it did not publish within ${TRANSCODE_READY_MS} ms`, { cause: error });
    }
  }

  /**
   * `redact`, telling the store when run `seq`'s frames keep missing the programme's deadline once it has joined
   * (`LateDrops`), for a read paced from capture.
   */
  private lateNoted(seq: number, redact: (line: string) => string): (line: string) => string {
    const drops = new LateDrops(this.time.now());
    return line => {
      if (line.includes(MOQ_EXPORT_LATE) && drops.dropped(this.time.now())) {
        this.store.trigger.late({ seq, at: this.time.now() });
      }
      return redact(line);
    };
  }

  /**
   * `redact`, saying once per run when `moq` counts the input from its arrival after all, as its broadcast advertises
   * no capture clock: the input is then not aligned with the others in the programme.
   */
  private unalignedNoted(redact: (line: string) => string): (line: string) => string {
    let noted = false;
    return line => {
      if (!noted && line.includes(MOQ_EXPORT_UNCLOCKED)) {
        noted = true;
        const { streamId } = this.stream;
        logger.warn('Not aligned: stream {streamId} has no capture clock, so it is paced from its arrival', {
          streamId
        });
      }
      return redact(line);
    };
  }

  /** Until nothing publishes into the path, for at most `VACATE_MS`. */
  private async vacated(): Promise<void> {
    const { program } = this.options;
    const deadline = this.time.now() + VACATE_MS;
    while (this.time.now() < deadline && (await program.publishing(this.path, AbortSignal.timeout(1_000)))) {
      await delay(50, undefined, { signal: this.stopping.signal });
    }
  }

  /**
   * What run `seq` runs for `delivery`. What admits the read is never on the command line: `moq` holds the relays and
   * token sent on the stream's relays socket, which it, its status socket, its rendition selection socket and their
   * secret are named to in its environment; a pull takes its source as MediaMTX's setting for its path (pull.ts).
   */
  private processRun(seq: number, delivery: Delivery): Run {
    const key = String(seq);
    // Whatever the process says of what it reads, its log says nothing of what admits it.
    const redactor = new Redactor();
    if (delivery.protocol !== 'moq') {
      redactor.set([delivery.url]);
      const { redact } = redactor;
      const env = { [PULL_SOURCE_VARIABLE]: mediamtxUrlOf(delivery.protocol, delivery.url, 'source') };
      return { key, binary: this.options.mediamtx, args: [this.config], env, redact };
    }
    redactor.set([delivery.url], delivery.token === undefined ? [] : [delivery.token]);
    const pacing = pacingOf(delivery);
    const noted = this.unalignedNoted(redactor.redact);
    const redact = pacing.delayFrom === 'capture' ? this.lateNoted(seq, noted) : noted;
    const target = this.options.program.pathUrl(this.path);
    const { sockets, selection } = this.options;
    const { streamId } = this.stream;
    sockets.relays(streamId).set(readerPeers(delivery, this.options.reach));
    const paths = {
      relays: sockets.pathOf('relays', streamId),
      status: sockets.pathOf('status', streamId),
      renditionSelection: selection
    };
    const args = moqExportArgs(readBroadcast(delivery), target, pacing);
    const env = { NO_COLOR: '1', ...moqSocketsEnv(paths, sockets.env) };
    return { key, binary: this.options.moq, args, env, redact };
  }
}

/**
 * The studio API doesn't serve `organisations.streams.connect` at a version this agent has: it is older than the
 * agent, and nothing can be relayed until it is updated (inputs.ts holds off asking).
 */
export class StudioTooOldError extends Error {
  constructor(options: ErrorOptions) {
    super('the studio API is older than this agent: it does not serve organisations.streams.connect', options);
  }
}

/**
 * How to read the stream, as the device, by whatever delivers it: by every protocol the relay plays, falling back to
 * the plain ones when the gateway chosen has no secure server. Throws if the API refuses it, is too old to be asked
 * (`StudioTooOldError`), or answers with a protocol the relay can't play.
 */
async function readDelivery(studio: Client, reach: RelayReach, stream: RelayedStream): Promise<Delivery> {
  const answer = await connectStream(studio, stream, PROTOCOLS);
  if (answer instanceof OperationVersionUnavailableError && answer.negotiated === undefined) {
    throw new StudioTooOldError({ cause: answer });
  }
  if (answer instanceof HttpError && answer.code === 'gateway_unavailable') {
    const plain = await connectStream(studio, stream, PLAIN_PROTOCOLS);
    return deliveryOf(stream, reach, plain);
  }
  return deliveryOf(stream, reach, answer);
}

function connectStream(studio: Client, stream: RelayedStream, protocols: readonly string[]) {
  return studio.organisations.streams.connect.v1({
    id: stream.organisationId,
    streamId: stream.streamId,
    protocols: [...protocols]
  });
}

type Answer = Awaited<ReturnType<typeof connectStream>>;

function deliveryOf(stream: RelayedStream, reach: RelayReach, answer: Answer): Delivery {
  if (answer instanceof Error) throw answer;
  const { connection, exposureId } = answer;
  const expiresAt = expiryOf(connection);
  if ('relay' in connection) {
    // From the relay it was placed on, its standby beside it (peers.ts); a read held alone, its token in its URL, from
    // the relay that answers now. The rest to stand by on, or move to if it stops.
    const alone = connection.tokenIn === 'path' || connection.token === undefined;
    const chosen = alone ? reach.choose(connection) : connection.relay;
    const others = [connection.relay, ...(connection.fallbacks ?? [])].filter(relay => relay !== chosen);
    const fallbacks = others.map(relay => relayDial(relay, connection).connect);
    const { connect: url, token } = relayDial(chosen, connection);
    const { broadcast } = connection;
    const read = { protocol: 'moq' as const, url, broadcast, fallbacks, exposureId, expiresAt };
    return token === undefined ? read : { ...read, token };
  }
  const protocol = PULLED_PROTOCOLS.find(pulled => pulled === connection.protocol);
  if (protocol === undefined) {
    throw new Error(`Stream ${stream.streamId} is delivered by ${connection.protocol}, which OBS cannot be given`);
  }
  // Not `new URL` alone: what it throws for a URL it can't parse carries the URL, and with it the token.
  if (!URL.canParse(connection.url))
    throw new Error(`Stream ${stream.streamId} is delivered at a URL that can't be read`);
  const url = withToken(new URL(connection.url), connection.token);
  return { protocol, url, exposureId, expiresAt };
}
