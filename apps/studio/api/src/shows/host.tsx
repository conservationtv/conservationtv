import { DurableObject, tracing } from 'cloudflare:workers';
import { Broadcast, layerComposition } from '@conservationtv/shows';
import {
  compose,
  encodeStreamMessage,
  loadYoga,
  sourceStream,
  type Bootstrap,
  type LayoutEngine,
  type StreamMessage
} from '@strangecyan/vignette';
import yoga from '@strangecyan/vignette/yoga.wasm';
import { trustedTransaction } from '../db/transaction.ts';
import { workerEnvironment } from '../env/bindings.ts';
import { withEnvironment } from '../env/env.ts';
import {
  broadcastBundle,
  showServe,
  type LayerRevisions,
  type PresentedLayer,
  type Presentation
} from './broadcast.ts';
import { showFramesOf, withFrames } from './frames.ts';
import { syncedShow } from './lineup.ts';

// One show, composed here and followed over hibernating WebSockets (docs/shows.md): its base, the grid, is a vignette
// show under the show's own ID, and each of its layers this API composes (one of packages/shows' compositions, with
// its params) is another, under the layer's ID, each followed on its own. Here they are all layers, the base the
// bottom one. The show's state lives in the database; what the object keeps is a cache of what each layer last
// composed (what a new socket is sent first: setup, then the latest update), and which layers those are. Nobody hands
// it state: `sync()` takes none, and reads the show
// and its streams itself, as trusted code, normalising the lineup in a transaction that holds the show's row
// (src/shows/lineup.ts). Every sync composes afresh and compares what that composed to with what is kept, so a change
// to the composition's code counts as much as a change to its state; followers are sent only what differs.
//
// Syncs run one at a time, so later ones always see later rows and revisions only go up. They are level-triggered: a
// sync asked for while one runs is queued behind it, and every other asked for meanwhile shares that queued one, so
// none is lost and at most one waits. A sync that fails is logged and changes nothing kept; it never throws, so it
// never resets the object (which would drop every follower), and the alarm carries on as the backstop. Composing,
// storing and sending, and handing a new socket what is kept, take turns (`inTurn`), so a socket accepted while a sync
// stores a new composition is never left on the old one.
//
// What syncs it: pokes, once whatever changed has committed (src/shows/pokes.ts); the first time it is followed since
// it started, which is after every deployment, so a composition from older code is brought up to date before anyone
// is sent it; and its own alarm, a minute on while anyone follows it, which is the backstop for a missed poke and the
// only way a subject that stopped reporting is noticed, since going stale writes nothing. The object builds its own
// environment from the Worker's bindings for each sync (src/env/bindings.ts), and closes it after. A sync that finds
// the show gone closes every socket and forgets the show, so its object answers 404 from then on; one that finds a
// layer gone closes that layer's sockets and forgets it.
//
// Two kinds of socket follow a layer, told apart by their tag, which names the layer. A member's or an output agent's
// follows the whole layer, signed in by its session or signature at the route (src/routes/shows.ts): the base at the
// show's own `…/follow`, a layer at `…/layers/:layerId/follow`. A frame page's (a clock, say, as OBS or an iframe opens
// it) follows only its own source, with no session, since such a page can't carry one: it is accepted
// only for a frame source the layer's composition places, and sent that source alone (vignette's `sourceStream`), whose params
// are what the page shows anyway, never the rest of the show. Its source is kept on the socket, so it survives
// hibernation.
//
// Everything hibernates: the object keeps nothing in memory between events that it cannot lose (no composer, no list
// of followers), and no open request keeps it awake. The sockets are the runtime's, found again by tag whenever there
// is something to send.

/**
 * What the object keeps of each layer: what it last composed to, under `composed:<layer ID>`, and when (epoch
 * milliseconds; none if it was kept before this was).
 */
interface Composed {
  bootstrap: Bootstrap;
  composedAt?: number;
}

/** Which layers are composed, the base first, so those gone are found. */
interface ComposedLayers {
  ids: string[];
}

const LAYERS_KEY = 'layers';

/** Where a layer's composition is kept. */
function composedKey(layerId: string): string {
  return `composed:${layerId}`;
}

/** Where the object kept its one composition before shows had layers: removed on the next sync. */
const LEGACY_COMPOSED_KEY = 'composed';

/** The show's ID, kept beside it for whenever the runtime does not say which object this is. */
const SHOW_ID_KEY = 'showId';

/** How long the alarm waits to sync again, while anyone follows. */
const RESYNC_MS = 60_000;

/** The tags of the two kinds of socket on a layer: a member following it, and a frame page following its source. */
function memberTag(layerId: string): string {
  return `member:${layerId}`;
}

function frameTag(layerId: string): string {
  return `frame:${layerId}`;
}

/** What a show or a layer that is gone closes its followers' sockets with: an application code, as 404 is for a request. */
const GONE_CODE = 4404;

/** What a frame page's socket carries through hibernation: the source it follows. */
interface FrameAttachment {
  source: string;
}

/** What a follow asks for: a layer by its ID, or the base (`…/follow`, `…/stream`), and whether a frame page asks. */
interface FollowRequest {
  layerId: string | undefined;
  frame: boolean;
  source: string | null;
}

/** The layer and kind of socket a follow's path names (src/routes/shows.ts). */
function followRequest(url: URL): FollowRequest {
  const match = /\/layers\/([^/]+)\/(?:follow|stream)$/u.exec(url.pathname);
  return {
    layerId: match?.[1],
    frame: url.pathname.endsWith('/stream'),
    source: url.searchParams.get('source')
  };
}

/** Yoga, compiled once per isolate: Workers cannot compile wasm at runtime, so it is imported as a module. */
let layout: Promise<LayoutEngine> | undefined = undefined;

function layoutEngine() {
  if (layout === undefined) layout = loadYoga(yoga);
  return layout;
}

/** The layer composed, its first snapshot at `revision`. */
async function composeLayer(
  layer: PresentedLayer,
  frameBuild: string | undefined,
  revision: number
): Promise<Bootstrap> {
  const engine = await layoutEngine();
  const { assets, serve } = layer;
  const composer = compose(layer.element, { revision, assets, serve, frameBuild, layout: engine });
  try {
    return await composer.bootstrap();
  } finally {
    composer.dispose();
  }
}

/** Whether two plain values are the same data. */
function same<Value>(left: Value, right: Value) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Whether two compositions show the same: the same setup, and the same snapshot but for its revision, which every
 * composition counts on. vignette's composer is deterministic (its IDs are the show's own), so this holds exactly
 * when nothing a target would see has changed.
 */
function sameComposition([leftSetup, leftUpdate]: Bootstrap, [rightSetup, rightUpdate]: Bootstrap) {
  if (!same(leftSetup, rightSetup)) return false;
  return same({ ...leftUpdate.snapshot, revision: 0 }, { ...rightUpdate.snapshot, revision: 0 });
}

/**
 * What a socket already following `previous` is sent for `next`: the update, after the setup if that changed. A setup
 * is the show's identity and where things are served, so in practice it is sent once.
 */
function changes(previous: Bootstrap | undefined, next: Bootstrap): StreamMessage[] {
  const [setup, update] = next;
  return previous && same(previous[0], setup) ? [update] : [setup, update];
}

/** A layer as a sync logs it: its revision before and after (the same when nothing changed), and who follows it. */
interface SyncedLayer {
  layerId: string;
  from: number | null;
  to: number;
  members: number;
  frames: number;
}

/** A layer as a sync left it: what its followers are sent, and its revision before and after. */
interface Recomposed {
  /** The update, and the setup before it when that changed; nothing when nothing did. */
  messages: StreamMessage[];
  /** The revision kept before, if it was composed before. */
  from: number | null;
  /** The revision kept now: `from` again when nothing changed. */
  to: number;
}

/**
 * Compose a layer and keep it, unless it composes to what is kept already. Revisions follow on from the kept
 * composition's.
 */
async function recomposeLayer(
  ctx: DurableObjectState,
  layer: PresentedLayer,
  frameBuild: string | undefined
): Promise<Recomposed> {
  const key = composedKey(layer.id);
  const previous = await ctx.storage.get<Composed>(key);
  const from = previous?.bootstrap[1].snapshot.revision ?? null;
  const revision = (from ?? 0) + 1;
  const bootstrap = await composeLayer(layer, frameBuild, revision);
  if (previous && from !== null && sameComposition(previous.bootstrap, bootstrap)) return { messages: [], from, to: from };
  await ctx.storage.put<Composed>(key, { bootstrap, composedAt: Date.now() });
  return { messages: changes(previous?.bootstrap, bootstrap), from, to: revision };
}

/**
 * Compose every layer of `presentation` and keep them, and which they are; forget any layer composed before that is
 * gone, closing its followers' sockets. Returns each layer as the sync left it, by layer.
 */
async function recompose(ctx: DurableObjectState, presentation: Presentation): Promise<Map<string, Recomposed>> {
  const before = await ctx.storage.get<ComposedLayers>(LAYERS_KEY);
  const sent = new Map<string, Recomposed>();
  for (const layer of presentation.layers) {
    sent.set(layer.id, await recomposeLayer(ctx, layer, presentation.frameBuild));
  }
  const ids = presentation.layers.map(layer => layer.id);
  const kept: ComposedLayers = { ids };
  if (!same(before, kept)) await ctx.storage.put<ComposedLayers>(LAYERS_KEY, kept);
  for (const gone of before?.ids.filter(id => !ids.includes(id)) ?? []) {
    for (const socket of ctx.getWebSockets(memberTag(gone))) socket.close(GONE_CODE, 'The layer is gone');
    for (const socket of ctx.getWebSockets(frameTag(gone))) socket.close(GONE_CODE, 'The layer is gone');
    await ctx.storage.delete(composedKey(gone));
  }
  await ctx.storage.delete(LEGACY_COMPOSED_KEY);
  return sent;
}

/** `messages` narrowed to one source, as a frame page follows it: the setup, and the update holding only that source. */
async function narrowed(messages: readonly StreamMessage[], source: string): Promise<string[]> {
  async function* batch() {
    yield* messages;
  }
  const result: string[] = [];
  for await (const message of sourceStream(batch(), source)) result.push(encodeStreamMessage(message));
  return result;
}

/** Whether the layer's composition places a frame source with this ID: the only sources a frame page may follow. */
function placesFrame(composed: Composed, sourceId: string): boolean {
  return composed.bootstrap[1].snapshot.sources.some(source => source.id === sourceId && source.kind === 'frame');
}

function sendAll(socket: WebSocket, messages: readonly string[]): void {
  for (const message of messages) socket.send(message);
}

/** The source a frame page's socket follows, as it was accepted with. */
function frameSource(socket: WebSocket): string {
  // SAFETY: every socket tagged `frame:<layer>` is accepted by `followFrame`, which attaches a FrameAttachment.
  return (socket.deserializeAttachment() as FrameAttachment).source;
}

export class ShowHost extends DurableObject<Env> {
  /** The sync running now, and the one queued behind it, which every sync asked for meanwhile shares. */
  private running: Promise<void> | undefined = undefined;
  private queued: Promise<void> | undefined = undefined;

  /** Whether a sync has succeeded since this instance started: until one has, what is kept may be older code's. */
  private current = false;

  /** The last step to take its turn (`inTurn`). */
  private turn: Promise<unknown> = Promise.resolve();

  /**
   * Look again (see the top of this file): read the show, compose each of its layers, and send what changed: each
   * layer's members the whole of it, each frame page its own source's part. Never throws: a failure is logged, and the alarm tries again.
   */
  sync(): Promise<void> {
    if (this.queued !== undefined) return this.queued;
    if (this.running === undefined) return this.start();
    const queued = this.running.then(() => {
      this.queued = undefined;
      return this.start();
    });
    this.queued = queued;
    return queued;
  }

  /**
   * Each layer's revision as composed now, by layer ID, the base under the show's own, and when that was composed:
   * what an output following the show should have drawn (src/health/evaluators.ts). Reads only what is kept: a show
   * not composed since its object started answers with what it last composed, or nothing.
   */
  async revisions(): Promise<LayerRevisions> {
    const kept = await this.ctx.storage.get<ComposedLayers>(LAYERS_KEY);
    const revisions: LayerRevisions = {};
    for (const id of kept?.ids ?? []) {
      const composed = await this.ctx.storage.get<Composed>(composedKey(id));
      if (!composed) continue;
      revisions[id] = { revision: composed.bootstrap[1].snapshot.revision, composedAt: composed.composedAt ?? null };
    }
    return revisions;
  }

  /** The alarm: sync again while anyone follows, and come back a minute on; stop once no one does. */
  async alarm(): Promise<void> {
    if (this.ctx.getWebSockets().length === 0) return;
    await this.sync();
    if (this.ctx.getWebSockets().length === 0) return;
    await this.ctx.storage.setAlarm(Date.now() + RESYNC_MS);
  }

  /**
   * A WebSocket following a layer: a member's or an agent's, or a frame page's following the source `?source=` names
   * (`…/stream`); the base's, at the show's own `…/follow` and `…/stream`. The first follow since the object started
   * syncs first, so nobody is sent a composition older code made, and a member following a show never composed has it
   * composed. Sent what a new socket needs, and accepted for hibernation; 404 while the layer is not composed, as for a
   * show or layer that is gone.
   */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    const follow = followRequest(new URL(request.url));
    // A frame page's route has no session, so it syncs only what was composed before: a show its object never
    // composed, or forgot, is refused without reading the database for whoever asks.
    if (!this.current && (!follow.frame || (await this.ctx.storage.get(LAYERS_KEY)) !== undefined)) await this.sync();
    const response = await this.inTurn(async () => {
      // The layer the path names, or the base, under the show's own ID, for the show's own path.
      const layerId = follow.layerId ?? (await this.showId());
      if (layerId === undefined) return new Response('The show is not there', { status: 404 });
      return follow.frame ? this.followFrame(layerId, follow.source) : this.followMember(layerId);
    });
    if (response.status !== 101) return response;
    try {
      await this.keepSyncing();
    } catch (error) {
      console.warn(JSON.stringify({ event: 'show_alarm_failed', showId: this.ctx.id.name, cause: String(error) }));
    }
    return response;
  }

  /** A member's or agent's socket on a layer, sent its bootstrap: setup, then the latest update. */
  private async followMember(layerId: string): Promise<Response> {
    const composed = await this.ctx.storage.get<Composed>(composedKey(layerId));
    if (!composed) return new Response('The layer is not there', { status: 404 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server!, [memberTag(layerId)]);
    sendAll(server!, composed.bootstrap.map(encodeStreamMessage));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A frame page's socket, sent its source's bootstrap: setup, then the update narrowed to it. */
  private async followFrame(layerId: string, sourceId: string | null): Promise<Response> {
    const composed = await this.ctx.storage.get<Composed>(composedKey(layerId));
    if (!composed || sourceId === null || !placesFrame(composed, sourceId)) {
      return new Response('No such frame source', { status: 404 });
    }
    const messages = await narrowed(composed.bootstrap, sourceId);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server!, [frameTag(layerId)]);
    server!.serializeAttachment({ source: sourceId } satisfies FrameAttachment);
    sendAll(server!, messages);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Targets only listen. */
  webSocketMessage(): void {}

  /**
   * Complete the closing handshake. Always with 1000: the code a client closed with may be one only the runtime reports
   * (1005 when no code was sent, 1006 when the connection dropped), which a socket may not send.
   */
  webSocketClose(socket: WebSocket): void {
    socket.close(1000, 'Closed');
  }

  /** Run a sync now, as the one running. */
  private start(): Promise<void> {
    const run = this.syncOnce().finally(() => {
      if (this.running === run) this.running = undefined;
    });
    this.running = run;
    return run;
  }

  /** One sync, start to end: never throws. */
  private async syncOnce(): Promise<void> {
    let showId: string | undefined = undefined;
    try {
      showId = await this.showId();
      const presentation = await this.present(showId);
      if (presentation === undefined) {
        await this.inTurn(() => this.forget());
        return;
      }
      const layers = await this.inTurn(async () => this.send(await recompose(this.ctx, presentation)));
      this.current = true;
      // Every sync says what it did, so a change that never reached a screen can be traced to here or past here.
      console.info(JSON.stringify({ event: 'show_synced', showId, layers }));
    } catch (error) {
      console.warn(JSON.stringify({ event: 'show_sync_failed', showId, cause: String(error) }));
    }
    try {
      await this.keepSyncing();
    } catch (error) {
      console.warn(JSON.stringify({ event: 'show_alarm_failed', showId, cause: String(error) }));
    }
  }

  /** Run `step` once every step before it has finished, and before any after it starts. */
  private inTurn<Result>(step: () => Promise<Result>): Promise<Result> {
    const result = this.turn.then(step);
    this.turn = result.catch(() => undefined);
    return result;
  }

  /**
   * What the show is composed from now, read in an environment of the object's own: its base, from the grid's state
   * resolved after normalising its lineup; each layer this API composes, from its composition and params (left out,
   * and logged, when its composition is gone or refuses the params it was kept with); the bundle; and where each is
   * served. None for a show that is gone; throws when it cannot be read.
   */
  private async present(showId: string | undefined): Promise<Presentation | undefined> {
    if (showId === undefined) return undefined;
    const { exports } = this.ctx;
    const context = { exports, waitUntil: (task: Promise<unknown>) => this.ctx.waitUntil(task), tracing };
    const { environment, close } = workerEnvironment(this.env, context);
    try {
      return await withEnvironment(environment, async () => {
        const synced = await trustedTransaction(() => syncedShow({ showId }), { name: 'show.sync' });
        if (synced === undefined) return undefined;
        const apiUrl = environment.variables.APP_URL;
        const bundle = await broadcastBundle(environment.assets, apiUrl);
        const { organisationId, state, frames, show } = synced;
        // The base lists the show's own frames among its assets, beside the bundle's; its layers the bundle's alone.
        const base: PresentedLayer = {
          id: showId,
          element: <Broadcast id={showId} state={state} frames={showFramesOf(organisationId, frames)} />,
          serve: showServe(organisationId, showId, undefined, apiUrl),
          assets: await withFrames(bundle.assets, organisationId, frames)
        };
        // The base, then each layer its composition composes; one whose composition is gone, or that refuses the
        // params it was kept with, is left out and logged, so the rest of the show still goes out.
        const layers: PresentedLayer[] = [base];
        for (const layer of synced.layers) {
          const composition = layerComposition(layer.composition);
          const element = composition?.compose(layer.id, layer.params, show);
          if (element === undefined) {
            const event = { event: 'show_layer_refused', showId, layerId: layer.id, composition: layer.composition };
            console.warn(JSON.stringify(event));
            continue;
          }
          const serve = showServe(organisationId, showId, layer.id, apiUrl);
          layers.push({ id: layer.id, element, serve, assets: bundle.assets });
        }
        return { showId, layers, frameBuild: bundle.frameBuild };
      });
    } finally {
      await close();
    }
  }

  /**
   * Send what changed on each layer: its members the whole of it, each frame page its own source's part. Returns each
   * layer's revisions, and how many members and frame pages follow it (and so were sent a change, if there was one).
   */
  private async send(sent: ReadonlyMap<string, Recomposed>): Promise<SyncedLayer[]> {
    const layers: SyncedLayer[] = [];
    for (const [layerId, { messages, from, to }] of sent) {
      const members = this.ctx.getWebSockets(memberTag(layerId));
      const frames = this.ctx.getWebSockets(frameTag(layerId));
      layers.push({ layerId, from, to, members: members.length, frames: frames.length });
      // A layer with anything to send: everything to its members, and each frame page's source narrowed once.
      if (messages.length === 0) continue;
      const whole = messages.map(encodeStreamMessage);
      for (const socket of members) sendAll(socket, whole);
      const bySource = new Map<string, Promise<string[]>>();
      for (const socket of frames) {
        const source = frameSource(socket);
        let part = bySource.get(source);
        if (part === undefined) bySource.set(source, (part = narrowed(messages, source)));
        sendAll(socket, await part);
      }
    }
    return layers;
  }

  /**
   * The show is gone: tell every follower so, and forget it, alarm and all, so the object answers 404 and stops waking.
   * Its sockets' clients may ask again; they are refused.
   */
  private async forget(): Promise<void> {
    for (const socket of this.ctx.getWebSockets()) socket.close(GONE_CODE, 'The show is gone');
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.current = false;
  }

  /**
   * Make sure the alarm will sync again while anyone follows. Never postpones one already set, so following again and
   * again cannot hold the backstop off.
   */
  private async keepSyncing(): Promise<void> {
    if (this.ctx.getWebSockets().length === 0) return;
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null) await this.ctx.storage.setAlarm(Date.now() + RESYNC_MS);
  }

  /**
   * Which show this object is: the name it was reached by, kept so it is known when the runtime does not say, as in an
   * alarm it may not.
   */
  private async showId(): Promise<string | undefined> {
    const name = this.ctx.id.name;
    if (name === undefined) return this.ctx.storage.get<string>(SHOW_ID_KEY);
    const kept = await this.ctx.storage.get<string>(SHOW_ID_KEY);
    if (kept !== name) await this.ctx.storage.put(SHOW_ID_KEY, name);
    return name;
  }
}
