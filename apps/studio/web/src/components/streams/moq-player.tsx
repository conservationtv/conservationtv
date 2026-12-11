import { useEffect, useRef, useState, type FC } from 'react';
import type { Clock, Delay, Net, Player, Signals, Video } from '@moq/watch';
import {
  PRIMARY_PRIORITY,
  STANDBY_PRIORITY,
  combinedConnectionStatus,
  desiredStandbyUrl,
  nextRelay,
  relayCandidates,
  retryBackoffMs
} from '@/components/streams/moq-failover';
import { useMoqPlaybackAttach, type MoqPlaybackHandle } from '@/components/streams/moq-playback-context';
import { useSyncGroupDelay } from '@/components/streams/sync-group-context';
import {
  awaitsFallback,
  FALLBACK_AFTER_MS,
  keepsFallback,
  watchedBroadcast
} from '@/components/streams/transcode-fallback';

export interface MoqPlayerProps {
  /** The relay URL to dial, without its credential (but for a relay that reads it from the URL's path). */
  url: string;
  /** What admits it: presented at connect, and in band on the live session whenever it changes. */
  tokens: string[];
  /**
   * Asked for a fresh credential at once, when the relay refuses the one it holds as expired: renewing ahead of time
   * did not reach it in time (a laptop waking, say). Without it, it waits for its next renewal.
   */
  onExpired?: () => void;
  /**
   * The same at each other relay that admits the credential, in the order to try them: dialed in turn while the one
   * it is on cannot be reached, or is reached and has stopped delivering the broadcast.
   */
  fallbacks?: string[];
  /**
   * The broadcast to watch under it. One `moq transcode` publishes (`<broadcast>/transcode.hang`, a delivery with made
   * sizes) falls back to the publisher's beside it while it is not there (transcode-fallback.ts).
   */
  broadcast: string;
  className?: string;
  /** The canvas it draws into, for whatever else shows its picture (a show's delay line). */
  ref?: (canvas: HTMLCanvasElement | null) => void;
  /** Whether to fetch and draw its picture. Without, it is heard only: nothing is drawn and no video is fetched. */
  video?: boolean;
  /**
   * Takes its sound, as a stream of the decoded audio, for something else to play (a show's mixer): the player itself
   * stays silent. Called with undefined while there is none. Without it, no audio is fetched at all.
   */
  onAudio?: (audio: MediaStream | undefined) => void;
  /** Told whether it shows a picture, as `data-picture` marks it: false until it does, and whenever it stops. */
  onPicture?: (picture: boolean) => void;
}

/**
 * Plays a MoQ broadcast into a canvas, whether or not it's on screen, and never out loud. A renewed credential is new
 * `tokens`, presented in band on the live sessions without a redial; only a new `url` (a renewal placed on another
 * relay, once the session it renewed had gone, or a relay that reads its token from the URL) moves the primary link. A
 * different broadcast starts a new player.
 *
 * When `fallbacks` names another relay, the player stays dual-homed over one shared `Origin.Producer`: `primary` dials
 * `url` at `PRIMARY_PRIORITY` and `standby` stays warm on the first fallback at `STANDBY_PRIORITY` (moq-failover.ts).
 * While both are up, `primary` carries the media and `standby` sits idle; if `primary` drops, `origin` switches to
 * `standby`'s route for the same publisher identity at once without redialing or flashing black, and during a drain or
 * renewal handover `standby` holds the new relay until `primary` connects. When neither link delivers for
 * `UNREACHED_FOR_MS` or `STALLED_FOR_MS` and more relays exist, `moveOn` rotates `primary` across the remaining
 * candidates. A transcoder's broadcast that is missing for `FALLBACK_AFTER_MS` gives way to its publisher's, the
 * camera's own pictures, until every link disconnects (transcode-fallback.ts); only that one not being there either
 * moves it on. A relay's refusal stops it: one for an expired credential asks for another at once (`onExpired`), and
 * any other waits for a new credential rather than trying the fallbacks with the same one.
 *
 * The canvas is marked `data-picture` while it shows a picture: the broadcast is announced (or being resumed on
 * another relay, `loading`), a frame has been drawn and frames are still arriving, so a move holds the last frame.
 * Otherwise the player paints it black, so a caller that wants whatever is beneath to show through hides it without
 * the mark (`opacity-0 data-picture:opacity-100`). It asks for the picture in the broadcast's
 * catalog closest to the size it is drawn at, in device pixels, as that changes, unless a part beside it chose one
 * (within a `MoqPlayback`, moq-playback-context.ts, which it hands its running player up to).
 *
 * It plays at `@moq/watch`'s own "auto" delay, unless it is within a `<SyncGroup>` (sync-group.tsx), which has every
 * player in it play the same distance behind capture: then at the delay the group reckons for it.
 */
export const MoqPlayer: FC<MoqPlayerProps> = props => {
  const { url, tokens, onExpired, fallbacks, broadcast, className, ref, video = true, onAudio, onPicture } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const primaryRef = useRef<Net.Connection | null>(null);
  const standbyRef = useRef<Net.Connection | null>(null);
  const primaryCooldownRef = useRef<Signals.Signal<number | undefined> | null>(null);
  const standbyCooldownRef = useRef<Signals.Signal<number | undefined> | null>(null);
  const primaryHandingOverRef = useRef<Signals.Signal<boolean> | null>(null);
  const [picture, setPicture] = useState(false);
  useEffect(() => {
    onPicture?.(picture);
  }, [onPicture, picture]);
  // The running player, for a `<SyncGroup>` around it to reckon its delay from; and that delay (none outside one), which
  // a player loaded later starts from and the running one follows.
  const [running, setRunning] = useState<Player | undefined>(undefined);
  const groupDelay = useSyncGroupDelay(running);
  const groupDelayRef = useRef(groupDelay);
  const delayRef = useRef<Signals.Signal<number | undefined> | null>(null);
  useEffect(() => {
    groupDelayRef.current = groupDelay;
    delayRef.current?.set(groupDelay);
  }, [groupDelay]);
  // The URL, its tokens, and who takes the sound, that a player loaded later starts from; then signals the running
  // player follows.
  const urlRef = useRef(url);
  const tokensRef = useRef<readonly string[]>(tokens);
  const heldRef = useRef<Signals.Signal<readonly string[]> | null>(null);
  const onExpiredRef = useRef(onExpired);
  useEffect(() => {
    onExpiredRef.current = onExpired;
  }, [onExpired]);
  const onAudioRef = useRef(onAudio);
  const takerRef = useRef<Signals.Signal<AudioTaker | undefined> | null>(null);
  // Whoever above wants the running player (a `MoqPlayback`): a player loaded later hands itself to whoever it is
  // then, and the running one moves to whoever it becomes.
  const attach = useMoqPlaybackAttach();
  const attachRef = useRef(attach);
  const handleRef = useRef<MoqPlaybackHandle | null>(null);
  useEffect(() => {
    attachRef.current = attach;
    const handle = handleRef.current;
    if (attach === undefined || handle === null) return;
    attach(handle);
    return () => attach(undefined);
  }, [attach]);
  // Every relay it may dial, the placed one first: feeds both standby selection and 3+ relay rotation.
  const relaysRef = useRef<readonly string[]>(relayCandidates(url, fallbacks));
  const relaysSignalRef = useRef<Signals.Signal<readonly string[]> | null>(null);
  useEffect(() => {
    const candidates = relayCandidates(url, fallbacks);
    relaysRef.current = candidates;
    relaysSignalRef.current?.set(candidates);
  }, [url, fallbacks]);
  // Only a new `url` moves the primary link; standby holds the target relay through handover until primary connects.
  useEffect(() => {
    urlRef.current = url;
    const primary = primaryRef.current;
    if (primary === null) return;
    // Flag handover synchronously before `primary.url` flushes so `desiredStandbyUrl` holds standby on the new target.
    if (primary.url.peek()?.href !== url && primary.status.peek() === 'connected') {
      primaryHandingOverRef.current?.set(true);
    }
    primaryCooldownRef.current?.set(undefined);
    primary.url.set(new URL(url));
  }, [url]);
  // Renewed tokens are presented in band on live sessions. Any link stopped by a refusal or cooling down redials on the
  // next macrotask so `@moq/signals` never coalesces the disable/re-enable toggle.
  useEffect(() => {
    tokensRef.current = tokens;
    const held = heldRef.current;
    if (held === null) return;
    held.set(tokens);
    const redial = (conn: Net.Connection | null, cooldown: Signals.Signal<number | undefined> | null) => {
      if (conn === null || cooldown === null) return;
      // Short-circuit any backoff or refusal stop into a macrotask disable/re-enable cycle with the fresh tokens.
      if (conn.error.peek() !== undefined || cooldown.peek() !== undefined) {
        cooldown.set(REDIAL_DELAY_MS, true);
      }
    };
    redial(primaryRef.current, primaryCooldownRef.current);
    redial(standbyRef.current, standbyCooldownRef.current);
  }, [tokens]);
  // Who takes the sound changes without a new player: one taken from it, or handed to it, keeps its picture playing.
  useEffect(() => {
    onAudioRef.current = onAudio;
    takerRef.current?.set(onAudio);
  }, [onAudio]);
  useEffect(() => {
    const canvas = video ? (canvasRef.current ?? undefined) : undefined;
    // The player is loaded only once one mounts, so the page doesn't carry it until something plays.
    let release: (() => void) | undefined = undefined;
    let unmounted = false;
    void import('@moq/watch').then(Watch => {
      if (unmounted) return;
      const origin = new Watch.Net.Origin.Producer();
      const held = new Watch.Signals.Signal<readonly string[]>(tokensRef.current);
      const relays = new Watch.Signals.Signal<readonly string[]>(relaysRef.current);
      const primaryCooldown = new Watch.Signals.Signal<number | undefined>(undefined);
      const standbyCooldown = new Watch.Signals.Signal<number | undefined>(undefined);
      const primaryHandingOver = new Watch.Signals.Signal(false);
      const initialStandby = desiredStandbyUrl({
        candidates: relaysRef.current,
        primaryUrl: urlRef.current,
        primaryStatus: 'disconnected',
        standbyUrl: undefined
      });
      const standbyWanted = new Watch.Signals.Signal(initialStandby !== undefined);
      // Let primary land in gatekeeper's ledger first so standby is admitted at weight 0, while still dialing quickly
      // if primary is unreachable at mount time.
      const standbyReady = new Watch.Signals.Signal(false);
      const primary = new Watch.Net.Connection({
        url: new URL(urlRef.current),
        tokens: held,
        enabled: true,
        consume: origin.withPriority(PRIMARY_PRIORITY)
      });
      const standby = new Watch.Net.Connection({
        url: initialStandby === undefined ? undefined : new URL(initialStandby),
        tokens: held,
        enabled: false,
        consume: origin.withPriority(STANDBY_PRIORITY)
      });
      // Claim against whichever link carries media right now: primary while connected, standby when primary is down.
      const viewers = new Watch.Signals.Derived(
        [primary.status, primary.viewers, standby.viewers],
        (status, primaryViewers, standbyViewers) =>
          status === 'connected' ? primaryViewers : (standbyViewers ?? primaryViewers)
      );
      // The size it is drawn at, and a picture chosen over it by a part beside it: the chosen one is played by name.
      const drawn = new Watch.Signals.Signal<Video.Target | undefined>(undefined);
      const chosen = new Watch.Signals.Signal<string | undefined>(undefined);
      const target = new Watch.Signals.Derived([drawn, chosen], (size, name) =>
        name === undefined ? size : { ...size, name }
      );
      const taker = new Watch.Signals.Signal<AudioTaker | undefined>(onAudioRef.current);
      // Sound is fetched and decoded only while someone takes it.
      const muted = new Watch.Signals.Derived([taker], take => take === undefined);
      // "auto", unless a sync group sets a delay in milliseconds.
      const delayMs = new Watch.Signals.Signal<number | undefined>(groupDelayRef.current);
      const delay = new Watch.Signals.Derived([delayMs], (ms): Delay =>
        ms === undefined ? 'auto' : Watch.Clock.Duration.millis(ms)
      );
      // The broadcast asked for, or once it has fallen back, the publisher's beside it.
      const fellBack = new Watch.Signals.Signal(false);
      const name = new Watch.Signals.Derived([fellBack], fell =>
        Watch.Net.Path.from(watchedBroadcast(broadcast, fell))
      );
      const player = new Watch.Player({
        origin: origin.consume(),
        name,
        enabled: true,
        delay,
        // Its claim on the active connection's receive estimate, which picks the picture it can take.
        viewer: { viewers },
        video: {
          canvas,
          target,
          // Keep downloading and drawing video off screen and in a background tab, rather than pausing until it's seen.
          visible: canvas ? 'always' : 'never'
        },
        // The player's own output is turned all the way down, so whoever takes its sound decides whether it is heard.
        audio: { muted, volume: 0 }
      });
      const watching = new Watch.Signals.Effect();
      watching.run(effect => setPicture(canvas !== undefined && showsPicture(effect, player)));
      watching.run(effect => {
        const take = effect.get(taker);
        if (take !== undefined) handOverAudio(effect, player, take);
      });
      // Once primary leaves `'connected'` for its new URL, handover is in flight and `primary.status` speaks for it.
      watching.run(effect => {
        if (effect.get(primary.status) !== 'connected') primaryHandingOver.set(false);
      });
      watching.run(effect => {
        if (effect.get(standbyReady)) return;
        // Release standby as soon as primary connects or fails, or after a brief stagger if primary hangs.
        if (effect.get(primary.status) === 'connected' || effect.get(primary.error) !== undefined) {
          standbyReady.set(true);
          return;
        }
        effect.timer(() => standbyReady.set(true), Watch.Clock.Duration.millis(STANDBY_STAGGER_MS));
      });
      watching.run(effect => {
        primary.enabled.set(effect.get(primaryCooldown) === undefined);
      });
      watching.run(effect => {
        standby.enabled.set(
          effect.get(standbyReady) && effect.get(standbyWanted) && effect.get(standbyCooldown) === undefined
        );
      });
      // Keep standby warm on a distinct fallback relay, holding it on the new primary URL through handover until
      // primary connects so the broadcast plays without a gap.
      watching.run(effect => {
        const candidates = effect.get(relays);
        const primaryUrl = effect.get(primary.url)?.href;
        // Treat an in-flight URL handover as connecting so standby stays on the target relay until primary settles.
        const primaryStatus = effect.get(primaryHandingOver) ? 'connecting' : effect.get(primary.status);
        const currentStandby = standby.url.peek()?.href;
        const desired = desiredStandbyUrl({
          candidates,
          primaryUrl,
          primaryStatus,
          standbyUrl: currentStandby
        });
        if (desired === undefined) {
          standbyWanted.set(false);
          return;
        }
        if (desired !== currentStandby) {
          standby.url.set(new URL(desired));
          standbyCooldown.set(undefined);
        }
        standbyWanted.set(true);
      });
      // A refusal stops the link: an expired credential on either link is renewed at once, and none is dialed elsewhere.
      const primaryRefusal = new Watch.Signals.Derived([primary.error], error => refusalOf(Watch.Net, error));
      const standbyRefusal = new Watch.Signals.Derived([standby.error], error => refusalOf(Watch.Net, error));
      const refusal = new Watch.Signals.Derived([primaryRefusal, standbyRefusal], (primaryError, standbyError) =>
        primaryError === 'expired' || standbyError === 'expired' ? 'expired' : (primaryError ?? standbyError)
      );
      watching.run(effect => {
        if (effect.get(refusal) === 'expired') onExpiredRef.current?.();
      });
      // `@moq/net` stops on an initial dial failure before a session is established; disable the stopped link during
      // backoff (releasing its origin snapshot hold) and retry until the relay comes back or rotate on 3+ relays.
      watchStoppedConnection(watching, Watch.Net, primary, standby, relays, primaryCooldown, Watch.Clock);
      watchStoppedConnection(watching, Watch.Net, standby, primary, relays, standbyCooldown, Watch.Clock);
      // Combined connectivity: connected while either primary or an enabled standby link is up.
      const connectionStatus = new Watch.Signals.Derived(
        [primary.status, standby.status, standby.enabled],
        combinedConnectionStatus
      );
      // Falls back once the transcoder's broadcast has been missing for its bar; tries it again on a fresh connection.
      const fallingBack = new Watch.Signals.Derived(
        [fellBack, connectionStatus, player.broadcast.out.status],
        (fell, status, there) =>
          awaitsFallback({ requested: broadcast, fellBack: fell, connection: status, broadcast: there })
      );
      watching.run(effect => {
        if (!keepsFallback(effect.get(connectionStatus))) fellBack.set(false);
      });
      watching.run(effect => {
        if (effect.get(fallingBack))
          effect.timer(() => fellBack.set(true), Watch.Clock.Duration.millis(FALLBACK_AFTER_MS));
      });
      // How it is doing, as one value that changes only when it does: the bar to move on starts there.
      const delivery = new Watch.Signals.Signal<Delivery>('unreached');
      watching.run(effect => delivery.set(deliveryOf(effect, connectionStatus, player, fallingBack)));
      const bars = {
        stalled: Watch.Clock.Duration.millis(STALLED_FOR_MS),
        unreached: Watch.Clock.Duration.millis(UNREACHED_FOR_MS)
      };
      const fruitless = { moves: 0 };
      watching.run(effect => {
        if (effect.get(refusal) !== undefined) return;
        moveOn(
          effect,
          primary,
          standby,
          standbyWanted,
          primaryHandingOver,
          primaryCooldown,
          delivery,
          relays,
          bars,
          fruitless
        );
      });
      const stopSizing = canvas ? followDrawnSize(canvas, drawn) : undefined;
      primaryRef.current = primary;
      standbyRef.current = standby;
      primaryCooldownRef.current = primaryCooldown;
      standbyCooldownRef.current = standbyCooldown;
      primaryHandingOverRef.current = primaryHandingOver;
      relaysSignalRef.current = relays;
      heldRef.current = held;
      takerRef.current = taker;
      delayRef.current = delayMs;
      setRunning(player);
      const handle = { player, chosen };
      handleRef.current = handle;
      attachRef.current?.(handle);
      release = () => {
        handleRef.current = null;
        attachRef.current?.(undefined);
        primaryRef.current = null;
        standbyRef.current = null;
        primaryCooldownRef.current = null;
        standbyCooldownRef.current = null;
        primaryHandingOverRef.current = null;
        relaysSignalRef.current = null;
        heldRef.current = null;
        takerRef.current = null;
        delayRef.current = null;
        setRunning(undefined);
        stopSizing?.();
        watching.close();
        player.close();
        primary.close();
        standby.close();
        origin.close();
      };
    });
    return () => {
      unmounted = true;
      release?.();
      setPicture(false);
    };
  }, [broadcast, video]);
  if (!video) return null;
  const attachCanvas = (canvas: HTMLCanvasElement | null) => {
    canvasRef.current = canvas;
    ref?.(canvas);
  };
  return <canvas ref={attachCanvas} className={className} data-picture={picture ? '' : undefined} />;
};

/**
 * Whether the player shows a picture: the broadcast is announced, or resumed on another relay (`loading`), a frame is
 * drawn, and frames are still arriving.
 */
function showsPicture(effect: Signals.Effect, player: Player): boolean {
  const status = effect.get(player.broadcast.out.status);
  const drawn = effect.get(player.renderer.out.timestamp) !== undefined;
  const stalled = effect.get(player.video.out.stalled);
  return (status === 'live' || status === 'loading') && drawn && !stalled;
}

/** How a relay refused the credential: renew it (`expired`), or not with this one (`refused`). */
type Refusal = 'expired' | 'refused';

/**
 * Whether the error that stopped a connection is a relay's refusal of its credential, as `@moq/net` reports one: a
 * session closed with an `Expired` code (renew and dial again), or an `Unauthorized` or `MalformedAuthToken` one (the
 * same credential fails again, wherever it is dialed). Anything else is an outage, retried and moved on from as before.
 */
function refusalOf(net: typeof Net, error: Error | undefined): Refusal | undefined {
  const refusals = new Map<number, Refusal>([
    [net.SessionCode.Expired, 'expired'],
    [net.SessionCode.Unauthorized, 'refused'],
    [net.SessionCode.MalformedAuthToken, 'refused']
  ]);
  // The session's close may come wrapped in what the dial or the reconnect loop made of it: its causes are looked at.
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof net.Errors.Session) return refusals.get(cause.code);
  }
  return undefined;
}

/**
 * Macrotask delay before re-enabling a stopped connection on token renewal so `@moq/signals` flushes `enabled = false`
 * (clearing `Reload`'s given-up URL) before `enabled = true` dials afresh.
 */
const REDIAL_DELAY_MS = 1;

/**
 * Maximum initial stagger before dialing `standby` when `primary` has neither connected nor failed yet, letting
 * `primary` register first so gatekeeper admits `standby` at weight 0 without delaying startup when `primary` is down.
 */
const STANDBY_STAGGER_MS = 250;

/**
 * Retries a connection that `@moq/net` stopped on a non-refusal dial failure (typically a relay down at mount time):
 * disables it during exponential backoff so its origin snapshot hold is released while the other link serves, then
 * rotates onto an unused candidate (when 3+ relays exist) and re-enables.
 */
function watchStoppedConnection(
  watching: Signals.Effect,
  net: typeof Net,
  connection: Net.Connection,
  otherConnection: Net.Connection,
  relays: Signals.Getter<readonly string[]>,
  cooldown: Signals.Signal<number | undefined>,
  clock: typeof Clock
) {
  let failures = 0;
  watching.run(effect => {
    if (effect.get(connection.status) === 'connected') failures = 0;
  });
  watching.run(effect => {
    const error = effect.get(connection.error);
    if (error === undefined || refusalOf(net, error) !== undefined) return;
    if (cooldown.peek() !== undefined) return;
    failures += 1;
    cooldown.set(retryBackoffMs(failures));
  });
  watching.run(effect => {
    const waitMs = effect.get(cooldown);
    if (waitMs === undefined) return;
    effect.timer(() => {
      // On a backoff retry (not a token-triggered redial), rotate onto an unused relay when 3+ candidates exist.
      if (waitMs > REDIAL_DELAY_MS) {
        const current = connection.url.peek()?.href;
        const other = otherConnection.url.peek()?.href;
        const rotated = nextRelay(relays.peek(), current, other);
        if (rotated !== undefined) connection.url.set(new URL(rotated));
      }
      cooldown.set(undefined);
    }, clock.Duration.millis(waitMs));
  });
}

/**
 * How a connection is doing: connected and delivering the broadcast; connected and waiting to fall back from a
 * transcoder's broadcast to its publisher's (transcode-fallback.ts); connected and not delivering; or not connected.
 */
type Delivery = 'delivering' | 'falling-back' | 'stalled' | 'unreached';

/**
 * How long the player may be connected without delivering the broadcast (not announced there, or no new picture), or
 * not connected at all, before `moveOn` rotates to another candidate relay.
 */
const STALLED_FOR_MS = 3_000;
const UNREACHED_FOR_MS = 2_000;

/** The most a bar grows to, doubled for each lap of every relay that delivered nothing: a broadcast off everywhere. */
const MOVE_ON_CAP_MS = 60_000;

/**
 * How the player is doing across its links: delivering while at least one link is connected, the broadcast live and
 * its picture not stalled; falling back while the transcoder's broadcast is not there, which is not yet a stall.
 */
function deliveryOf(
  effect: Signals.Effect,
  connectionStatus: Signals.Getter<Net.Connection.Status>,
  player: Player,
  fallingBack: Signals.Getter<boolean>
): Delivery {
  const status = effect.get(connectionStatus);
  if (status !== 'connected') return 'unreached';
  if (effect.get(fallingBack)) return 'falling-back';
  const live = effect.get(player.broadcast.out.status) === 'live';
  const stalled = effect.get(player.video.out.stalled);
  return live && !stalled ? 'delivering' : 'stalled';
}

/** How many moves running delivered nothing: each lap of the relays among them doubles the bar (`moveOn`). */
interface FruitlessMoves {
  moves: number;
}

/** The bars to move on at, as durations of the player's clock. */
interface MoveOnBars {
  stalled: Clock.Duration;
  unreached: Clock.Duration;
}

/**
 * Rotates `primary` to the next relay among `relays` that `standby` does not already hold once neither link has
 * delivered for its bar: `STALLED_FOR_MS` connected, `UNREACHED_FOR_MS` not. With one or two relays, both candidates
 * are already dialed so there is nowhere else to rotate; with three or more, `primary` sweeps the remaining relays
 * while `standby` stays warm. Each lap that delivers nothing doubles the bar, up to `MOVE_ON_CAP_MS`, until something
 * delivers.
 */
function moveOn(
  effect: Signals.Effect,
  primary: Net.Connection,
  standby: Net.Connection,
  standbyWanted: Signals.Getter<boolean>,
  primaryHandingOver: Signals.Signal<boolean>,
  primaryCooldown: Signals.Signal<number | undefined>,
  delivery: Signals.Getter<Delivery>,
  relays: Signals.Getter<readonly string[]>,
  bars: MoveOnBars,
  fruitless: FruitlessMoves
) {
  const state = effect.get(delivery);
  const dialing = effect.get(primary.url)?.href;
  const candidates = effect.get(relays);
  if (state === 'delivering') {
    fruitless.moves = 0;
    return;
  }
  // The player falls back to the publisher's broadcast first, which may well be there.
  if (state === 'falling-back') return;
  const bar = state === 'stalled' ? bars.stalled : bars.unreached;
  const laps = Math.floor(fruitless.moves / Math.max(candidates.length, 1));
  const scale = Math.min(2 ** laps, MOVE_ON_CAP_MS / bar.asMillis());
  effect.timer(() => {
    // Skip whichever relay standby already holds so 2-relay clusters do not pointlessly swap live links.
    const avoid = standbyWanted.peek() ? standby.url.peek()?.href : undefined;
    const next = nextRelay(relays.peek(), dialing, avoid);
    if (next === undefined) return;
    fruitless.moves += 1;
    if (primary.status.peek() === 'connected') primaryHandingOver.set(true);
    primaryCooldown.set(undefined);
    primary.url.set(new URL(next));
  }, bar.mul(scale));
}

/** Who takes a player's sound: handed a stream of it, and undefined once there is none for them. */
type AudioTaker = (audio: MediaStream | undefined) => void;

/**
 * Hands the player's decoded sound over as a `MediaStream`, bridged out of the player's own `AudioContext` (where
 * `audio.out.root` lives) by a destination node in that context; undefined while there is none. Whoever it was handed
 * to is the one told it is gone, even once someone else, or nobody, takes the sound.
 */
function handOverAudio(effect: Signals.Effect, player: Player, take: AudioTaker) {
  const context = effect.get(player.audio.out.context);
  const root = effect.get(player.audio.out.root);
  if (!context || !root) {
    take(undefined);
    return;
  }
  const destination = new MediaStreamAudioDestinationNode(context);
  root.connect(destination);
  take(destination.stream);
  effect.cleanup(() => {
    root.disconnect(destination);
    take(undefined);
  });
}

/** How often to look at the drawn size again regardless, for a scale an ancestor's transform changed. */
const RESIZE_BACKSTOP_MS = 2000;

/**
 * Keeps `target` at the size the canvas is drawn at, in device pixels: on a resize of the canvas or of the vignette
 * stage around it, on a window resize (which also catches a change of pixel ratio), and every couple of seconds for a
 * scale applied by a transform, which no resize reports (a stage scales its scene; a show's slot scales its source).
 */
function followDrawnSize(canvas: HTMLCanvasElement, target: Signals.Signal<Video.Target | undefined>): () => void {
  // Set only when the size changed: any new target, even an equal one, has the player choose its picture again.
  const measure = () => {
    const next = drawnSize(canvas);
    const current = target.peek();
    if (next?.width === current?.width && next?.height === current?.height) return;
    target.set(next);
  };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(canvas);
  const stage = canvas.closest('[data-vignette-stage]');
  if (stage) observer.observe(stage);
  window.addEventListener('resize', measure);
  const backstop = window.setInterval(measure, RESIZE_BACKSTOP_MS);
  return () => {
    observer.disconnect();
    window.removeEventListener('resize', measure);
    window.clearInterval(backstop);
  };
}

/** The canvas's drawn size in device pixels, transforms included; undefined while it is not drawn at all. */
function drawnSize(canvas: HTMLCanvasElement): Video.Target | undefined {
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return undefined;
  const ratio = window.devicePixelRatio || 1;
  return { width: Math.round(rect.width * ratio), height: Math.round(rect.height * ratio) };
}
