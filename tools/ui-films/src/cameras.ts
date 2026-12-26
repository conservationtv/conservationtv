import { readFileSync } from 'node:fs';
import type { Page, Route } from 'playwright';
import { answer, change, type JsonObject } from './answers.ts';
import { NOW } from './stage.ts';
import { openStudio } from './studio.ts';
import { MADE, madeId, World } from './studio-world.ts';

// Cameras to film the studio with: pictures in the players' places, and an agent that answers for each camera, which
// turns, tilts and zooms on the film's clock as it is told. The picture is the simulator's own stand-in, looked at from
// where the camera points; nothing here is a real camera's.

/** The typical world's cameras. */
export const CAMERAS = {
  badger: '019e58c6-6179-7288-b752-9e9e23341d69',
  capybara: '019ceb5d-c4fb-7553-b1a3-0f479d4f5aad',
  kestrel: '019e03a0-3e25-728f-9ea3-3028edf2b5a5',
  flamingo: '019e0d02-c08c-7572-979b-00fd011b61d4',
  feeding: '019e20c2-7d1e-765a-9806-f986d7ab9751',
  hedgehog: '019e5a21-7e34-786d-bfdf-150cdb55519a'
};

/** The browser the films are seen in, as the agent knows it. */
export const SELF = 'f1'.repeat(32);

export interface View {
  pan: number;
  tilt: number;
  zoom: number;
}

interface Position extends View {
  focus: number;
}

/** A camera as its film starts: where it points, and whether its picture is a night's. */
interface Seen extends Position {
  id: string;
  name: string;
  night: boolean;
}

const seen = (id: string, name: string, pan: number, tilt: number, zoom: number, night = false): Seen => ({
  id,
  name,
  pan,
  tilt,
  zoom,
  focus: 0.62,
  night
});

const SEEN: Seen[] = [
  seen(CAMERAS.badger, 'Badger overhead', 12, 0, 0.12),
  seen(CAMERAS.capybara, 'Capybara east', 47, -3, 0.2),
  seen(CAMERAS.kestrel, 'Kestrel close-up', 107, 3, 0.35),
  seen(CAMERAS.flamingo, 'Flamingo cam', -22, -5, 0.05),
  seen(CAMERAS.feeding, 'Feeding station close-up', 77, -8, 0.4),
  seen(CAMERAS.hedgehog, 'Hedgehog wide', -58, -2, 0.1, true),
  // One that a film adds.
  seen(madeId(3), 'Otter holt', 134, -4, 0.3)
];

const PICTURE = readFileSync(
  new URL('../../../apps/simulator/desktop/src/browser-picture.svg', import.meta.url),
  'utf8'
)
  .replace(/^<svg[^>]*>/u, '')
  .replace(/<\/svg>\s*$/u, '')
  // Its layers, from the back: the sky, the hills, the ground and the trees.
  .replaceAll(/\n {2}(?=<(?:rect|path|g))/gu, '<!---->');

/** As a night-mode camera sees it, in grey. */
const NIGHT = PICTURE.replaceAll(/(sky|ground)/gu, '$1-night').replaceAll(
  /#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/gu,
  (_, r: string, g: string, b: string) => {
    const light = 0.35 * parseInt(r, 16) + 0.5 * parseInt(g, 16) + 0.15 * parseInt(b, 16);
    const grey = Math.round(light * 0.62)
      .toString(16)
      .padStart(2, '0');
    return `#${grey}${grey}${grey}`;
  }
);

interface Scene {
  viewBox: string;
  body: string;
}

/**
 * The picture from where a camera points, 60° across at its widest: it goes on to either side as its own reflection,
 * and up and down as plain sky and ground. Runs in the page too, so it uses nothing outside itself.
 */
function sceneOf(picture: string, { pan, tilt, zoom }: View): Scene {
  const width = 480 / (1 + 3 * zoom);
  const left = 240 + pan * 8 - width / 2;
  const top = 135 - tilt * 8 - width * (9 / 32);
  const night = picture.includes('sky-night');
  // Each a hair wider than its place, so no seam shows between them.
  const tiles: string[] = [];
  for (let n = Math.floor(left / 480); n <= Math.floor((left + width) / 480); n++) {
    const way =
      n % 2 === 0
        ? `translate(${n * 480 - 0.3} 0) scale(1.00125 1)`
        : `translate(${(n + 1) * 480 + 0.3} 0) scale(-1.00125 1)`;
    tiles.push(way);
  }
  // A layer at a time over all of them, so nothing of one tile's edge lies over the next.
  const [defs, ...layers] = picture.split('<!---->');
  const drawn = layers.flatMap(layer => tiles.map(way => `<g transform="${way}">${layer}</g>`));
  const ends = `<rect x="-9600" y="-900" width="19200" height="901" fill="${night ? '#737373' : '#9fc3d9'}"/><rect x="-9600" y="269" width="19200" height="900" fill="${night ? '#363636' : '#4c6340'}"/>`;
  return { viewBox: `${left} ${top} ${width} ${(width * 9) / 16}`, body: defs + ends + drawn.join('') };
}

/** A still from where a camera or a preset points. */
export const stillOf = (view: View, night = false) => {
  const { viewBox, body } = sceneOf(night ? NIGHT : PICTURE, view);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="${viewBox}">${body}</svg>`;
};

/** Pictures for cameras that are a person's own, by what they look at. */
export const STILLS = {
  pond: stillOf({ pan: -19, tilt: -2, zoom: 0.12 }),
  trees: stillOf({ pan: 24, tilt: 1, zoom: 0.4 })
};

const AXIS_CAPABILITIES = {
  moves: ['absolute', 'relative', 'point', 'region', 'continuous'],
  pan: { min: -170, max: 170 },
  tilt: { min: -20, max: 20 },
  zoom: true,
  focus: true,
  options: [
    { key: 'autofocus', label: 'Autofocus', values: ['on', 'off'] },
    { key: 'ircutfilter', label: 'IR cut filter', values: ['auto', 'on', 'off'] }
  ],
  actions: [{ name: 'wiper', label: 'Run the wiper' }]
};

/** What a camera says it can do. */
export type Capabilities = Omit<typeof AXIS_CAPABILITIES, 'pan' | 'tilt'> &
  Partial<Pick<typeof AXIS_CAPABILITIES, 'pan' | 'tilt'>>;

export const FIXED: Capabilities = { moves: [], zoom: false, focus: false, options: [], actions: [] };

/** Who a camera says is moving it. */
interface Holder {
  peer: string;
  expiresAt: string;
}

/** A camera in the page: where it is, how it is moving, and who hears of it. */
export interface FilmCamera extends Seen {
  capabilities: Capabilities | null;
  options: Record<string, string>;
  holder: Holder | null;
  /** How fast it is being driven, each axis from -1 to 1. */
  drive: Position;
  /** Where it is on its way to. */
  going?: Going;
  /** Why it takes no commands, as the agent says it. */
  refuses?: string;
  heldBySelf: number;
  /** Tells everyone following it where it is. */
  tell: () => void;
}

interface Going {
  from: Position;
  to: Position;
  at: number;
  takes: number;
}

/** A device an agent hears on its network. */
export interface Neighbour {
  kind: 'axis';
  address: string;
  webUrl: string;
  name?: string;
  model?: string;
  serialNumber?: string;
  rtspPort?: number;
  via: string[];
  seenAt: string;
}

/** A command as the app sends it, by its kind. */
interface Command extends Partial<Position> {
  kind: string;
  x: number;
  y: number;
  width: number;
  height: number;
  key: string;
  value: string;
}

/** Something the player says, as it is now. */
interface Playing {
  peek: () => string | undefined;
}

/** A player as the film stands for it, as far as films look into it. */
export interface FilmPlayer {
  canvas?: HTMLCanvasElement;
  /** The name of what it plays. */
  plays?: Playing;
  /** Says it has a picture now, for one that began without. */
  came: () => void;
  behind?: number;
  /** The delay it plays at, in milliseconds. */
  delay: () => number;
  /** Says what its broadcast's clock is, for a sync group to place it by. */
  advertise: () => void;
}

interface Installed {
  cameras: (Seen & Pick<FilmCamera, 'capabilities'>)[];
  operations: string;
  day: string;
  night: string;
  self: string;
}

declare global {
  var filmScene: typeof sceneOf;
  /** The agent's cameras by name, for a film to change. */
  var filmCameras: Map<string, FilmCamera>;
  /** What the first of the agents hears on its network, and how long they all take to say so, in milliseconds. */
  var filmNeighbours: Neighbour[];
  var filmNeighboursIn: number;
  /** Set to an agent's failure to have none of them answer. */
  var filmAgentGone: string | undefined;
  /** How long after a player appears its picture does, in milliseconds. */
  var filmPictureIn: number;
  /** How much later than the one before it each picture comes, in milliseconds. */
  var filmPictureStep: number;
  /**
   * How far behind each camera its picture arrives, in milliseconds, in the players' order: with it, each picture has
   * the time it was taken at written in its corner, as many cameras write it.
   */
  var filmBehind: number[] | undefined;
  var filmPlayers: FilmPlayer[] | undefined;
  var filmAgent: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

/** Runs in the page, before the app: the agent, its cameras, and the pictures. */
function install({ cameras, operations, day, night, self }: Installed) {
  const AXES = ['pan', 'tilt', 'zoom', 'focus'] as const;
  const STILL = { pan: 0, tilt: 0, zoom: 0, focus: 0 };
  const LIMITS = { pan: [-170, 170], tilt: [-20, 20], zoom: [0, 1], focus: [0, 1] } as const;
  // How far each goes in a second at full speed.
  const SPEEDS = { pan: 34, tilt: 15, zoom: 0.55, focus: 0.3 };
  globalThis.filmNeighbours = [];
  globalThis.filmNeighboursIn = 0;
  globalThis.filmPictureIn = 0;
  globalThis.filmPictureStep = 0;
  globalThis.filmCameras = new Map();
  const later = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
  const followers = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
  for (const camera of cameras) {
    followers.set(camera.id, new Set());
    const made: FilmCamera = {
      ...camera,
      options: { autofocus: 'on', ircutfilter: 'auto' },
      holder: null,
      drive: { ...STILL },
      heldBySelf: -Infinity,
      tell: () => {
        const { pan, tilt, zoom, focus, options, holder } = made;
        const observedAt = new Date().toISOString();
        const data = JSON.stringify({ position: { pan, tilt, zoom, focus }, options, holder, observedAt });
        const event = new TextEncoder().encode(`event: state\ndata: ${data}\n\n`);
        for (const follower of followers.get(camera.id) ?? []) follower.enqueue(event);
      }
    };
    globalThis.filmCameras.set(camera.name, made);
  }
  const find = (id: string) => [...globalThis.filmCameras.values()].find(camera => camera.id === id)!;

  const within = (axis: (typeof AXES)[number], value: number) =>
    Math.min(LIMITS[axis][1], Math.max(LIMITS[axis][0], value));
  const pointOf = ({ pan, tilt, zoom, focus }: Position): Position => ({ pan, tilt, zoom, focus });

  const go = (camera: FilmCamera, to: Partial<Position>) => {
    const from = pointOf(camera);
    const goal = { ...from, ...to };
    for (const axis of AXES) goal[axis] = within(axis, goal[axis]);
    const far = Math.max(Math.hypot(goal.pan - from.pan, goal.tilt - from.tilt) / 45, Math.abs(goal.zoom - from.zoom));
    camera.going = { from, to: goal, at: performance.now(), takes: Math.min(1500, 450 + far * 900) };
  };

  // What a command has the camera do: driven until told otherwise, or on its way to somewhere, in the picture's own
  // measure where that is a point or a part of it.
  const run = (camera: FilmCamera, command: Command) => {
    const across = 60 / (1 + 3 * camera.zoom);
    const { kind, x, y, width, height } = command;
    camera.heldBySelf = performance.now();
    camera.holder = { peer: self, expiresAt: new Date(Date.now() + 4000).toISOString() };
    if (kind === 'drive') {
      camera.going = undefined;
      camera.drive = { ...STILL, ...command };
      // Focused by hand, it no longer focuses itself.
      if (camera.drive.focus !== 0) camera.options = { ...camera.options, autofocus: 'off' };
    } else camera.drive = { ...STILL };
    if (kind === 'moveTo') {
      const { kind: _kind, ...to } = command;
      go(camera, to);
    }
    if (kind === 'moveToPoint')
      go(camera, {
        pan: camera.pan + (x - 0.5) * across,
        tilt: camera.tilt - (y - 0.5) * across * (9 / 16)
      });
    if (kind === 'moveToRegion')
      go(camera, {
        pan: camera.pan + (x + width / 2 - 0.5) * across,
        tilt: camera.tilt - (y + height / 2 - 0.5) * across * (9 / 16),
        zoom: ((1 + 3 * camera.zoom) / Math.max(width, height) - 1) / 3
      });
    if (kind === 'configure') camera.options = { ...camera.options, [command.key]: command.value };
    camera.tell();
  };

  type Said = Record<string, string | object[]>;
  const json = (body: Said, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const command = async (camera: FilmCamera, sent: Command) => {
    // A command that takes the camera somewhere is answered as it gets under way.
    await later(sent.kind === 'moveTo' ? 420 : sent.kind === 'run' ? 900 : 40);
    if (camera.refuses) return json({ error: camera.refuses, error_description: camera.refuses }, 409);
    run(camera, sent);
    return new Response(null, { status: 204 });
  };

  const follow = (camera: FilmCamera) => {
    const all = followers.get(camera.id)!;
    let own: ReadableStreamDefaultController<Uint8Array> | undefined = undefined;
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        own = controller;
        all.add(controller);
        camera.tell();
      },
      cancel: () => void (own && all.delete(own))
    });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  };

  // Answers as an agent does, by the path asked for.
  const agent: typeof globalThis.filmAgent = async (input, init) => {
    const request = new Request(input, init);
    const { pathname, hostname } = new URL(request.url);
    if (pathname.endsWith('/operations.json'))
      return new Response(operations, { headers: { 'Content-Type': 'application/json' } });
    const [, area, id, what] = pathname.split('/');
    if (area === 'neighbours') {
      await later(globalThis.filmNeighboursIn);
      return json({ neighbours: hostname.startsWith('agent0') ? globalThis.filmNeighbours : [] });
    }
    if (area === 'cameras' && !id)
      return json({
        cameras: [...globalThis.filmCameras.values()].map(({ id: own, capabilities: can }) => ({
          id: own,
          capabilities: can
        }))
      });
    if (area === 'cameras' && what === 'events') return follow(find(id));
    if (area === 'cameras' && what === 'commands') return command(find(id), (await request.json()).command);
    return json({ error: 'not_found', error_description: `Not simulated: ${pathname}` }, 404);
  };

  globalThis.filmAgent = agent;

  // Moves a camera on by some seconds, to where it is going or as it is driven, and says whether it moved.
  const move = (camera: FilmCamera, seconds: number): boolean => {
    const { going } = camera;
    if (going) {
      const p = Math.min(1, (performance.now() - going.at) / going.takes);
      const eased = p * p * p * (10 - 15 * p + 6 * p * p);
      for (const axis of AXES) camera[axis] = going.from[axis] + (going.to[axis] - going.from[axis]) * eased;
      if (p === 1) camera.going = undefined;
      return true;
    }
    let moved = false;
    for (const axis of AXES) {
      if (camera.drive[axis] === 0) continue;
      camera[axis] = within(axis, camera[axis] + camera.drive[axis] * SPEEDS[axis] * seconds);
      moved = true;
    }
    return moved;
  };

  // A picture over each player's canvas, which stays as it is under it, for the app to take its thumbnails from.
  const pictures = new Map<HTMLCanvasElement, Shown>();
  interface Shown {
    camera: FilmCamera;
    frame: HTMLDivElement;
    svg: SVGSVGElement;
    since: number;
    tiles: string;
    /** The time its picture was taken, and how far behind now that is. */
    clock: HTMLDivElement;
    lag?: number;
  }

  /** The camera a player plays: its stream's, where a film says whose that is, or the one named nearest around it. */
  const cameraOf = (canvas: HTMLCanvasElement) => {
    const plays = globalThis.filmPlayers?.find(own => own.canvas === canvas)?.plays;
    if (globalThis.filmStreams) return globalThis.filmCameras.get(globalThis.filmStreams[String(plays?.peek())] ?? '');
    for (let at = canvas.parentElement; at; at = at.parentElement) {
      // Or the one a film says, where nothing around it is named after a camera.
      if (at.dataset.filmCamera) return globalThis.filmCameras.get(at.dataset.filmCamera);
      const named = [...globalThis.filmCameras.values()].filter(({ name }) => at.textContent.includes(name));
      if (named.length > 0) return named[0];
    }
    return undefined;
  };

  const frame = (canvas: HTMLCanvasElement): Shown | undefined => {
    const camera = cameraOf(canvas);
    if (!camera) return undefined;
    const div = document.createElement('div');
    div.dataset.filmPicture = camera.name;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('preserveAspectRatio', 'xMidYMid slice');
    svg.style.cssText = 'display:block;width:100%;height:100%';
    const clock = document.createElement('div');
    clock.style.cssText =
      'position:absolute;left:3%;top:4%;padding:1px 6px;border-radius:3px;background:#0009;color:#fff;font:600 13px/1.5 var(--font-mono)';
    div.append(svg);
    canvas.width = 1280;
    canvas.height = 720;
    canvas.after(div);
    // The picture is placed within what holds its player, and goes wherever that does.
    const held = canvas.parentElement!;
    if (getComputedStyle(held).position === 'static') held.style.position = 'relative';
    return { camera, frame: div, svg, since: performance.now(), tiles: '', clock };
  };

  // The time in the corner of a player's picture, which catches up or falls back to where the player is to be.
  const tellTime = (canvas: HTMLCanvasElement, shown: Shown) => {
    const player = globalThis.filmPlayers?.find(own => own.canvas === canvas);
    if (player?.behind === undefined) return;
    const lag = player.behind + player.delay();
    shown.lag = shown.lag === undefined ? lag : shown.lag + (lag - shown.lag) * 0.07;
    // The local time of the films' day, in tenths of a second.
    const taken = new Date(Date.now() - shown.lag + 3_600_000).toISOString();
    shown.clock.textContent = taken.slice(11, 21);
    shown.frame.append(shown.clock);
  };

  const draw = (canvas: HTMLCanvasElement, shown: Shown) => {
    const { camera, frame: div, svg, since } = shown;
    const { borderRadius } = getComputedStyle(canvas);
    const nth = [...pictures.keys()].indexOf(canvas);
    const ready = performance.now() - since >= globalThis.filmPictureIn + nth * globalThis.filmPictureStep;
    if (ready) globalThis.filmPlayers?.find(own => own.canvas === canvas)?.came();
    div.style.cssText = `position:absolute;pointer-events:none;overflow:hidden;left:${canvas.offsetLeft}px;top:${canvas.offsetTop}px;width:${canvas.offsetWidth}px;height:${canvas.offsetHeight}px;border-radius:${borderRadius};${ready ? '' : 'display:none'}`;
    // The player's own canvas is empty, and not kept with every frame.
    canvas.style.opacity = ready ? '0' : '';
    const { viewBox, body } = globalThis.filmScene(camera.night ? night : day, camera);
    svg.setAttribute('viewBox', viewBox);
    // Sharp where it was focused to begin with, and softer the further from there.
    const soft = Math.abs(camera.focus - 0.62) * 14;
    svg.style.filter = soft > 0.05 ? `blur(${soft.toFixed(2)}px)` : '';
    tellTime(canvas, shown);
    if (body === shown.tiles) return;
    shown.tiles = body;
    svg.innerHTML = body;
  };

  // Every player on the page has its picture over it, and one that has gone takes its picture with it.
  const show = () => {
    for (const [canvas, { frame: div }] of pictures) {
      if (canvas.isConnected) continue;
      div.remove();
      pictures.delete(canvas);
    }
    for (const canvas of document.querySelectorAll<HTMLCanvasElement>(
      'canvas.aspect-video, .aspect-video > canvas, [data-vignette-layer] canvas'
    )) {
      const shown = pictures.get(canvas) ?? frame(canvas);
      if (!shown) continue;
      pictures.set(canvas, shown);
      draw(canvas, shown);
    }
  };

  let last = performance.now();
  let told = 0;
  // Each camera moved on by the time since the last turn, telling its followers ten times a second while it moves.
  const turn = () => {
    const now = performance.now();
    for (const camera of globalThis.filmCameras.values()) {
      const moved = move(camera, (now - last) / 1000);
      // Let go of a few seconds after it was last moved from here.
      const lapsed = camera.holder?.peer === self && now - camera.heldBySelf > 4000;
      if (lapsed) camera.holder = null;
      if (lapsed || (moved && now - told >= 100)) camera.tell();
    }
    if (now - told >= 100) told = now;
    last = now;
    show();
  };
  setInterval(turn, 1000 / 60);
}

/** Stands for the library that dials agents: every connection is the film's own agent. */
const DIALLER = `
export const isSharedEndpointSupported = () => true;
export const createSharedEndpoint = async () => ({ close: async () => undefined });
const dialled = [];
export const connect = async (_endpoint, ticket) => {
  if (globalThis.filmAgentGone) throw new Error(globalThis.filmAgentGone);
  if (!dialled.includes(ticket)) dialled.push(ticket);
  return { peer: { endpointId: 'agent' + dialled.indexOf(ticket) }, close: () => undefined, fetch: (input, init) => globalThis.filmAgent(input, init) };
};
`;

/** Stands for the library that plays streams: always connected, and offering three sizes of a picture it doesn't draw. */
const playerOf = (real: string) => `
import { Clock, Net as RealNet, Signals } from '${real}?real';
export { Clock, Signals };
const { Signal } = Signals;
class Connection {
  constructor({ url }) {
    this.url = url?.peek ? url : new Signal(url);
    this.status = new Signal('connected');
    this.error = new Signal(undefined);
    this.viewers = new Signal(undefined);
    this.enabled = new Signal(true);
  }
  close() {}
}
export const Net = Object.create(RealNet, { Connection: { value: Connection } });
const size = (codedWidth, codedHeight, bitrate) => ({ codec: 'avc1.640028', codedWidth, codedHeight, bitrate });
const SIZES = {
  'video/1080p': size(1920, 1080, 6_000_000),
  'video/720p': size(1280, 720, 3_000_000),
  'video/360p': size(640, 360, 800_000)
};
export class Player {
  constructor({ name, video, delay }) {
    const track = new Signal('video/720p');
    this.broadcast = { out: { status: new Signal('live') } };
    const drawn = new Signal(globalThis.filmPictureIn > 0 ? undefined : 1);
    this.renderer = { out: { timestamp: drawn } };
    this.came = () => void (drawn.peek() ?? drawn.set(1));
    this.canvas = video.canvas;
    this.plays = name;
    // Where a sync group finds it: showing its camera so far behind, over its own way here and the delay it is given.
    const players = (globalThis.filmPlayers = globalThis.filmPlayers ?? []);
    this.behind = globalThis.filmBehind?.[players.length % globalThis.filmBehind.length];
    const millis = ms => ({ asMillis: () => ms });
    this.delay = () => (delay.peek() === 'auto' ? 300 : delay.peek().asMillis());
    this.sync = {
      out: { delay: { peek: () => millis(this.delay()) }, instant: new Signal(false) },
      now: () => (this.behind === undefined ? undefined : millis(Date.now() - ${NOW.getTime()} - this.behind - this.delay()))
    };
    // Its broadcast says what its clock is only once the film has it: until then no group can place it.
    const catalog = new Signal(undefined);
    this.broadcast.out.catalog = catalog;
    this.advertise = () => catalog.set({ sync: { clock: { wall: ${NOW.getTime() - 1_577_836_800_000}, timescale: 1000 } } });
    this.video = { out: { stalled: new Signal(false) }, source: { out: { available: new Signal(SIZES), track } } };
    this.audio = { out: { context: new Signal(undefined), root: new Signal(undefined) } };
    this.watching = new Signals.Effect();
    this.watching.run(effect => track.set(effect.get(video.target)?.name ?? 'video/720p'));
    players.push(this);
  }
  close() {
    this.watching.close();
  }
}
`;

/** Where a preset's picture is of, as its thumbnail's version says it, for the picture to be drawn from. */
const picturedFrom = ({ pan, tilt, zoom }: View) => `svg-${pan}_${tilt}_${zoom}`;

/** Presets with a picture each, in the units cameras are controlled in now. */
export const presetOf = (n: number, name: string, pan: number, tilt: number, zoom: number, pictured = true) => ({
  id: `019f0000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  name,
  createdAt: '2026-05-12T09:00:00.000Z',
  position: { pan, tilt, zoom },
  thumbnail: pictured ? picturedFrom({ pan, tilt, zoom }) : null
});
export type Preset = ReturnType<typeof presetOf>;

export const PRESETS: Preset[] = [
  presetOf(1, 'home', 12, 0, 0.12),
  presetOf(2, 'sett', 2, -6, 0.62),
  presetOf(3, 'pond', -19, -7, 0.35),
  presetOf(4, 'far trees', 21, 2, 0.8),
  presetOf(5, 'feeder', 47, -4, 0.45),
  presetOf(6, 'ridge', 34, 3, 0.2)
];

export interface CameraOptions {
  /** Each camera's presets, by its ID: a list of the film's own, which its writes change. */
  presets?: Record<string, Preset[]>;
  /** What some cameras can do, by name, rather than everything; null for one that hasn't said yet. */
  capabilities?: Record<string, Capabilities | null>;
}

/** The cameras as the API lists them. */
export interface CameraList extends JsonObject {
  cameras: ListedCamera[];
}

export interface ListedCamera extends JsonObject {
  id: string;
}

const expiresIn = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();

const text = (route: Route) => route.fetch().then(response => response.text());

/** What the API grants a browser that asks to control a camera. */
export const allowed = () => ({
  grant: 'grant',
  expiresAt: expiresIn(30),
  agent: { id: '019ccc6f-daad-7601-953f-32b356f4e85a', publicId: 'a9'.repeat(32) }
});

/** Has the API grant this browser control of any camera. */
export const allowControl = (page: Page) => answer(page, 'POST', /\/cameras\/[^/]+\/control$/u, allowed);

/** Readies a page for cameras: their pictures in the players, and an agent to control them through. */
export async function withCameras(page: Page, { presets = {}, capabilities = {} }: CameraOptions = {}) {
  const operations = readFileSync(
    new URL('../../../apps/agent/contract/contracts/operations.json', import.meta.url),
    'utf8'
  );
  await page.addInitScript(`globalThis.filmScene = ${sceneOf.toString()}`);
  await page.addInitScript(install, {
    cameras: SEEN.map(camera => ({
      ...camera,
      capabilities: camera.name in capabilities ? capabilities[camera.name] : AXIS_CAPABILITIES
    })),
    operations,
    day: PICTURE,
    night: NIGHT,
    self: SELF
  });
  await page.route(/\/assets\/shared-(?!worker)[^/]*\.js$/u, async route => {
    const body = await text(route);
    await route.fulfill({
      contentType: 'text/javascript',
      body: body.includes('createSharedEndpoint') ? DIALLER : body
    });
  });
  await page.route(/\/assets\/watch-[^/]*\.js$/u, route =>
    route.fulfill({ contentType: 'text/javascript', body: playerOf(new URL(route.request().url()).pathname) })
  );
  await answer(page, 'PUT', /\/browser$/u, () => ({
    id: '019f0000-0000-7000-8000-00000000b001',
    kind: 'browser',
    name: 'This browser',
    networkId: null,
    createdAt: '2026-05-12T09:00:00.000Z',
    publicKey: 'made-up',
    publicId: SELF,
    // Thirty-two sevens: the key of nothing.
    privateKey: Buffer.alloc(32, 7).toString('base64url')
  }));
  await answer(page, 'POST', /\/iroh-sessions$/u, () => ({
    relay: { url: 'https://relay.example' },
    lease: { id: 'lease', grantId: 'grant', expiresAt: expiresIn(60) }
  }));
  await allowControl(page);
  await answer(page, 'POST', /\/streams\/[^/]+\/connections$/u, (_, url) => ({
    exposureId: '019f0000-0000-7000-8000-00000000e001',
    gatewayId: 'conservationtv',
    connection: {
      protocol: 'moq',
      relay: 'https://relay.example',
      path: '/film',
      broadcast: url.pathname.split('/').at(-2),
      token: 'token',
      expiresAt: expiresIn(60)
    }
  }));
  // Of the API's, not the page of the same path.
  await change<CameraList>(page, /\/w\/.*\/cameras$/u, ({ cameras }) => ({
    cameras: cameras.map(camera => ({ ...camera, presets: presets[camera.id] ?? [] }))
  }));
  await page.route(/\/presets\/[^/]+\/thumbnail/u, route => {
    const from = new URL(route.request().url()).searchParams.get('v');
    if (route.request().method() !== 'GET' || !from) return route.fallback();
    const [pan, tilt, zoom] = from.slice(4).split('_').map(Number);
    return route.fulfill({ contentType: 'image/svg+xml', body: stillOf({ pan, tilt, zoom }) });
  });
}

/** The camera's picture with what is done with it, as one card, on its page and among the controls. */
export const DECK = '.bg-card:has(> div canvas.aspect-video):has([data-slot="tabs"])';
export const PICTURE_LAYER = '[role="application"][aria-label*="picture focused"]';
/** The picture, with whatever is over it. */
export const VIEW = `${DECK} > .relative`;

/** What a deck is made of, for a film to show only what it uses. */
const DECK_PARTS = {
  picture: VIEW,
  name: `${VIEW} > p`,
  modes: '[aria-label="What a press on the picture does"]',
  hint: `${VIEW} > .pointer-events-none.bottom-3`,
  bar: `${DECK} [data-slot="page-tabs-bar"]`,
  save: `${DECK} [data-slot="page-tabs-bar"] > :last-child`,
  notice: `${DECK} :is([data-slot="alert"], [data-slot="empty"])`,
  stick: `${DECK} div:has(> [aria-label^="Joystick"])`,
  zoom: `${DECK} div:has(> [aria-label="Zoom"])`,
  gamepad: `${DECK} button[aria-label^="Switch the gamepad"]`,
  presets: `${DECK} [data-slot="tabs-content"] [data-slot="scroll-area"]`,
  scrollbar: `${DECK} [data-slot="scroll-area-scrollbar"]`,
  about: `${DECK} [data-slot="tabs-content"] > p`,
  options: `${DECK} [data-slot="tabs-content"] div:has(> label)`,
  actions: `${DECK} div:has(> div > [aria-label^="Focus nearer"]) > :not(:has(> [aria-label^="Focus nearer"]))`,
  focus: `${DECK} div:has(> [aria-label^="Focus nearer"])`,
  position: `${DECK} dl > :not(:nth-child(4))`,
  focused: `${DECK} dl > :nth-child(4)`
};
export type DeckPart = keyof typeof DECK_PARTS;
export const deckPart = (name: DeckPart) => DECK_PARTS[name];

/**
 * Leaves only what a film uses of the deck, close together and `width` wide, so they are looked at
 * from as near as they can be. Nothing about how they work is changed.
 */
export async function onlyOnDeck(page: Page, kept: DeckPart[], width = 480) {
  const names = Object.keys(DECK_PARTS).filter((name): name is DeckPart => name in DECK_PARTS);
  const left = names.filter(name => !kept.includes(name)).map(name => DECK_PARTS[name]);
  // What saves a position is on the tabs' bar.
  if (kept.includes('save'))
    left.splice(left.indexOf(DECK_PARTS.bar), 1, `${DECK} [data-slot="page-tabs-bar"] > :first-child`);
  const presets = `${DECK} [data-slot="tabs-content"] > div:has(> [data-slot="scroll-area"])`;
  // The presets are beside the joystick, or in the middle without it.
  const alone =
    kept.includes('stick') || kept.includes('zoom')
      ? ''
      : `${presets} > :not([data-slot="scroll-area"]) { display: none !important }
       ${presets} > [data-slot="scroll-area"] { flex: 0 1 auto !important; margin: 0 auto }`;
  await page.addStyleTag({
    content: `${left.join(', ')} { display: none !important }
      ${alone}
      ${DECK} { width: ${width}px !important; border-color: transparent !important; overflow: visible !important }
      ${VIEW} { border-radius: 12px; overflow: hidden }
      ${DECK} [data-slot="page-tabs-bar"] { ${kept.includes('bar') ? '' : 'border: 0 !important; justify-content: center'} }
      ${DECK} dl { grid-template-columns: repeat(3, 1fr) !important }
      ${DECK} [data-slot="tabs-content"]:is([data-ending-style], [data-hidden]) { display: none !important }
      ${DECK} [data-slot="tabs-content"] > div:has([aria-label^="Joystick"]) > :first-child { border: 0 !important; padding-top: 14px; width: ${kept.includes('presets') && kept.includes('stick') ? 'auto' : '100%'} }`
  });
  await page.waitForTimeout(300);
}

/** Changes a camera, by what the world calls it, as if someone else had. */
export const setCamera = (page: Page, name: string, changes: Partial<FilmCamera>) =>
  page.evaluate(
    ([of, to]) => {
      const camera = globalThis.filmCameras.get(of)!;
      Object.assign(camera, to);
      camera.tell();
    },
    [name, changes] as const
  );

/** Lets the page hear its agent and draw what it heard. */
export const heard = (page: Page) => page.waitForTimeout(80);

/** A camera's own page. */
export async function openCamera(page: Page, id: string, options?: CameraOptions, ready = '[aria-label="Zoom"]') {
  await withCameras(page, options);
  await openStudio(page, `/cameras/${id}`, ready);
}

interface KeptCamera {
  id: string;
  settings: JsonObject;
  state: string;
  aliases: string[];
  presets: Preset[];
  device: KeptDevice;
}

interface KeptDevice {
  name: string;
  networkId: string;
}

interface KeptStream {
  sourceDeviceId: string | null;
}

export interface KeptOptions extends CameraOptions {
  /** The only cameras there are, with their streams. */
  only?: string[];
}

/** What the world's cameras are written to do: what is kept of each write, and what it answers. */
function keepPresets(world: World, find: (id: string) => KeptCamera) {
  const presetIn = (id: string, preset: string) => find(id).presets.find(own => own.id === preset)!;
  const one = /^\/cameras\/([^/]+)\/presets\/([^/]+)$/u;
  const thumbnail = /^\/cameras\/([^/]+)\/presets\/([^/]+)\/thumbnail$/u;
  world.on('POST', /^\/cameras\/([^/]+)\/presets$/u, (body, [id]) => {
    const preset = { ...body, id: madeId(1), thumbnail: null, createdAt: MADE };
    find(id).presets.push(preset);
    return { ...preset, cameraId: id };
  });
  world.on('PATCH', one, (body, [id, preset]) => ({ ...Object.assign(presetIn(id, preset), body), cameraId: id }));
  world.on('DELETE', one, (_, [id, preset]) => {
    find(id).presets = find(id).presets.filter(own => own.id !== preset);
  });
  world.on('PUT', thumbnail, (_, [id, preset]) => {
    const own = presetIn(id, preset);
    own.thumbnail = picturedFrom(own.position);
    return { ...own, cameraId: id };
  });
  world.on('DELETE', thumbnail, (_, [id, preset]) => ({
    ...Object.assign(presetIn(id, preset), { thumbnail: null }),
    cameraId: id
  }));
}

/** Readies a page for cameras of a world that keeps what is written to them, once the film answers. */
export async function keepCameras(page: Page, { only, ...options }: KeptOptions = {}): Promise<World> {
  await withCameras(page, options);
  // After the cameras' own answers, so it goes before them.
  const world = await World.over(page);
  const [listed, sent] = await Promise.all([World.read('/cameras', 2), World.read('/streams', 2)]);
  const all: KeptCamera[] = listed.cameras;
  let cameras = all.filter(({ id }) => only?.includes(id) ?? true);
  for (const camera of cameras) camera.presets = structuredClone(options.presets?.[camera.id] ?? []);
  const every: KeptStream[] = sent.streams;
  const streams = every.filter(({ sourceDeviceId: from }) => from === null || cameras.some(({ id }) => id === from));
  const find = (id: string) => cameras.find(camera => camera.id === id)!;
  world.serve('/cameras', () => ({ cameras }));
  world.serve('/streams', () => ({ streams }));
  keepPresets(world, find);
  // A camera comes with its stream, sent on its network and to conservation.tv as the others are.
  world.on('POST', /^\/cameras$/u, ({ name, networkId, settings, state = 'enabled', aliases = [] }) => {
    const device = { ...all[0].device, name, networkId, createdAt: MADE };
    const camera = { id: madeId(3), settings, state, aliases, device, presets: [] };
    cameras.push(camera);
    const [first, second] = [madeId(5), madeId(6)];
    const like = structuredClone(sent.streams[0]);
    const exposures = [
      { ...like.exposures[0], id: first, upstreamExposureId: second },
      { ...like.exposures[1], id: second }
    ];
    streams.push({ ...like, id: madeId(4), name, sourceDeviceId: camera.id, createdAt: MADE, exposures });
    return camera;
  });
  world.on('PATCH', /^\/cameras\/([^/]+)$/u, ({ settings, state, aliases }, [id]) => {
    // Its credentials are never said again, so nothing is kept of them.
    const camera = find(id);
    return Object.assign(camera, {
      settings: settings ?? camera.settings,
      state: state ?? camera.state,
      aliases: aliases ?? camera.aliases
    });
  });
  world.on('DELETE', /^\/cameras\/([^/]+)$/u, (_body, [id]) => {
    cameras = cameras.filter(camera => camera.id !== id);
  });
  world.on('PATCH', /^\/devices\/([^/]+)$/u, (body, [id]) => ({ id, ...Object.assign(find(id).device, body) }));
  return world;
}

/** A page of the studio, of such a world. */
export async function openKept(page: Page, path: string, ready: string, options?: KeptOptions): Promise<World> {
  const world = await keepCameras(page, options);
  await openStudio(page, path, ready);
  return world;
}
