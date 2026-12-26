import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Page, WebSocketRoute } from 'playwright';
import { originOf } from './apps.ts';
import { withCameras } from './cameras.ts';
import { openStudio, ORGANISATION, SHOW } from './studio.ts';
import type { Film } from './film.ts';
import type { Part, Stage } from './stage.ts';
import { bringTo, ISOLATED, marked, putAway, room, SMALL, without } from './studio-parts.ts';
import { answer, MADE, madeId, World } from './studio-world.ts';

// The made-up organisation's shows, with a memory of what the films do to them, and their stage: composed by the code
// that composes the real ones (compose-show.ts), and followed by the page over the sockets it follows them by. The
// cameras' pictures are the stand-ins of cameras.ts, and so is what a layer's page would draw.

/* oxlint-disable typescript/no-explicit-any -- the API's own shapes, which the app holds them to as it reads them. */
type Json = any;

export const STREAMS = {
  hedgehog: '019e5def-94c2-782b-a534-ae35372fca74',
  badger: '019e7b82-b66b-7553-a10d-54cbfedaf674',
  kestrel: '019e302c-a5eb-714e-b8ec-b51fc1dc31d9',
  feeding: '019e6a15-6f55-764d-bb09-e2f0b05f448c',
  capybara: '019dce66-1d93-723e-9987-8b80ceaaa890',
  flamingo: '019e66bf-ce92-7fb6-9906-6e43620ea379',
  /** One with no camera: somebody's phone, out in the field. */
  phone: madeId(30)
};
export const CLOCK = '019b4ed0-4883-709b-96d6-8509512cef30';
export const BANNER = madeId(31);

const CODES = new Map([
  [STREAMS.hedgehog, 'HEDG'],
  [STREAMS.badger, 'BADG'],
  [STREAMS.kestrel, 'KEST'],
  [STREAMS.feeding, 'FEED'],
  [STREAMS.capybara, 'CAPY'],
  [STREAMS.flamingo, 'FLAM']
]);

export interface Shows {
  world: World;
  /** The show the films are of, as its page reads it. */
  show: Json;
  shows: Json[];
  streams: Json[];
  frames: Json[];
  /** The streams a gateway says are live. */
  live: Set<string>;
  /** Whether what is on the stage is kept from whoever follows it for now. */
  held?: boolean;
  /** Composes the show as it is now for whoever follows it, and waits for their page to have it. */
  compose: () => Promise<void>;
}

const all = new WeakMap<Page, Shows>();
export const showsOf = (page: Page) => all.get(page)!;

const API = () => `${originOf('studio')}/w/typical/organisations/${ORGANISATION}`;
const ASSETS = '/show/assets/';
const assetOf = (name: string) => `${originOf('studio')}${ASSETS}${name}`;

interface Composition {
  id: string;
}

const TSX = fileURLToPath(new URL('../../../apps/studio/scenarios/node_modules/.bin/tsx', import.meta.url));
const COMPOSE = fileURLToPath(new URL('compose-show.ts', import.meta.url));
const SHOWS_PROJECT = fileURLToPath(new URL('../../../packages/shows/tsconfig.json', import.meta.url));

/** What a page following each composition is sent. */
function composed(compositions: Composition[]): Promise<string[][]> {
  return new Promise((resolve, reject) => {
    const child = execFile(TSX, ['--tsconfig', SHOWS_PROJECT, COMPOSE], { maxBuffer: 1 << 26 }, (error, written) => {
      if (error) return reject(error);
      return resolve(
        written
          .trim()
          .split('\n')
          .map(line => JSON.parse(line))
      );
    });
    child.stdin!.end(compositions.map(each => JSON.stringify(each)).join('\n'));
  });
}

/** What the show's base is composed from, as apps/studio/api/src/shows gathers it. */
function stateOf({ show, live }: Shows) {
  const stream = ({ streamId, name, code }: Json) => ({
    organisationId: ORGANISATION,
    streamId,
    name,
    code,
    card: live.has(streamId) ? 'loading' : 'offline'
  });
  const mix = ({ volumeDb, muted, syncOffsetMs }: Json) => ({ volumeDb, muted, syncOffsetMs, from: null });
  const cameras = show.lineup.filter((each: Json) => each.position !== null && each.position <= show.slots);
  const taking = show.takeoverMix;
  return {
    slots: show.slots,
    cameras: cameras.map(stream),
    takeover: taking && { ...stream(taking), live: show.takeoverLive },
    audio: Object.fromEntries(
      [...cameras, ...(taking ? [taking] : [])].map((each: Json) => [each.streamId, mix(each)])
    ),
    mix: { volumeDb: show.volumeDb, muted: show.muted }
  };
}

/** The show's stage: who follows it, and what they were last sent. */
async function follow(page: Page, shows: Shows) {
  const followers = new Map<string, Set<WebSocketRoute>>();
  const sent = new Map<string, string[]>();
  let revision = 0;
  shows.compose = async () => {
    const { show, frames } = shows;
    revision += 1;
    const serve = {
      assets: assetOf(''),
      frames: `${originOf('studio')}/show/frames.html`,
      stream: `ws${API().slice(4)}/shows/${show.id}/stream`
    };
    const own = frames.filter(({ frame }) => frame === 'none').map(({ slots }) => [slots, null]);
    const mix = { volumeDb: show.volumeDb, muted: show.muted };
    const compositions = [
      { id: show.id, state: stateOf(shows), frames: Object.fromEntries(own), serve, revision },
      // One from elsewhere is a page over everything too, as far as these films see.
      ...show.layers.map(({ id, url, composition, params }: Json) => ({
        id,
        layer: url ? { composition: 'web', params: { url: 'https://overlays.example/' } } : { composition, params },
        mix,
        serve,
        revision
      }))
    ];
    const messages = await composed(compositions);
    for (const [i, { id }] of compositions.entries()) {
      sent.set(id, messages[i]);
      if (shows.held) continue;
      for (const socket of followers.get(id) ?? []) socket.send(messages[i][1]);
    }
    await page.waitForTimeout(120);
  };
  await page.routeWebSocket(/\/shows\/[^/]+\/(?:layers\/[^/]+\/)?follow$/u, socket => {
    const [, show, layer] = /\/shows\/([^/]+)\/(?:layers\/([^/]+)\/)?follow$/u.exec(socket.url())!;
    const id = layer ?? show;
    followers.set(id, (followers.get(id) ?? new Set()).add(socket));
    socket.onClose(() => void followers.get(id)?.delete(socket));
    // What it is comes first, and what is on it next.
    for (const message of (sent.get(id) ?? []).slice(0, shows.held ? 1 : 2)) socket.send(message);
  });
  await page.routeWebSocket(/^wss:\/\/overlays\.example/u, socket => {
    const from = shows.show.layers.find((each: Json) => each.url !== null);
    for (const message of sent.get(from?.id) ?? []) socket.send(message);
  });
  await shows.compose();
}

declare global {
  /** Which of the made-up cameras each stream's picture is from, by the stream's ID. */
  var filmStreams: Record<string, string> | undefined;
}

/** Runs in the page: says whose picture each stream is, and draws what the pages of the show's layers would. */
function stand(streams: Record<string, string>) {
  globalThis.filmStreams = { ...streams };
  for (const [id, name] of Object.entries(streams))
    if (name === 'Field phone') globalThis.filmStreams[id] = 'Otter holt';
  const outline = (width: number) =>
    [-1, 0, 1]
      .flatMap(x => [-1, 0, 1].map(y => [x, y]))
      .filter(([x, y]) => x !== 0 || y !== 0)
      .map(([x, y]) => `${x * width}px ${y * width}px 0 #000`)
      .join(', ');
  // complexity: a clock, or a page.
  const draw = ({ title }: HTMLIFrameElement) => (title === 'clock' ? clock() : page());
  const drawn = new Map<HTMLIFrameElement, HTMLElement>();
  const time = (timeZone: string) =>
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'short'
    }).format(new Date());
  // As packages/shows/src/clock.frame.tsx draws it.
  const clock = () => {
    const box = document.createElement('div');
    box.style.cssText = `position:absolute;inset:0;box-sizing:border-box;display:flex;align-items:flex-start;justify-content:flex-end;padding:0 24px;line-height:96px;font:700 48px/96px Nunito,sans-serif;font-variant-numeric:tabular-nums;color:#fff;text-shadow:${outline(4)};white-space:nowrap`;
    return box;
  };
  const page = () => {
    const box = document.createElement('div');
    box.style.cssText =
      'position:absolute;left:480px;bottom:90px;width:960px;height:150px;border-radius:40px;background:#123c35ee;color:#fff;font:700 58px/150px Nunito,sans-serif;text-align:center';
    box.textContent = 'Feeding time at 5 pm';
    return box;
  };
  // Each frame has its own drawing, made once, which goes as the frame does.
  const clean = () => {
    for (const [frame, box] of drawn) {
      if (frame.isConnected) continue;
      box.remove();
      drawn.delete(frame);
    }
  };
  const made = (frame: HTMLIFrameElement) => {
    const box = draw(frame);
    frame.after(box);
    drawn.set(frame, box);
  };
  // complexity: a frame there wasn't is drawn, and each clock says the time.
  const redraw = () => {
    clean();
    const frames = document.querySelectorAll<HTMLIFrameElement>('[data-vignette-layer] iframe');
    for (const frame of frames) if (!drawn.has(frame)) made(frame);
    const now = time(globalThis.filmZone ?? 'America/Chicago');
    for (const [{ title }, box] of drawn) if (title === 'clock') box.textContent = now;
  };
  setInterval(redraw, 50);
}

declare global {
  /** The zone the show's clock reads. */
  var filmZone: string | undefined;
}

export interface ShowOptions {
  /** Whether its stage is on the film: else nothing is composed for it, and it stays empty. */
  stage?: boolean;
  /** Whether there are pictures without it, as an armed takeover has. */
  pictures?: boolean;
}

/** Answers what the app reads of the shows, and what their stage is drawn with. */
async function serveReads(page: Page, own: Shows, exposures: Json[]) {
  const { world } = own;
  world.serve('/shows', () => ({ shows: own.shows }));
  world.serve(`/shows/${SHOW}`, () => own.show);
  world.serve(`/shows/${SHOW}/frames`, () => ({ frames: own.frames }));
  world.serve('/streams', () => ({ streams: own.streams }));
  world.serve('/streams/live', () => ({
    exposures: [
      ...exposures.map((each: Json) => ({ ...each, live: own.live.has(each.streamId) })),
      { ...exposures[0], id: madeId(32), streamId: STREAMS.phone, live: own.live.has(STREAMS.phone) }
    ]
  }));
  await page.route(
    url => url.pathname.startsWith(ASSETS),
    route => {
      const name = new URL(route.request().url()).pathname.slice(ASSETS.length);
      return route.fulfill({
        path: fileURLToPath(new URL(`../../../packages/shows/src/assets/${name}`, import.meta.url))
      });
    }
  );
  await page.route(/\/show\/frames\.html|^https:\/\/overlays\.example/u, route =>
    route.fulfill({ contentType: 'text/html', body: '' })
  );
}

/** The streams, with the phone's. */
const withPhone = (streams: Json[]) => [
  ...streams,
  {
    ...streams[0],
    id: STREAMS.phone,
    name: 'Field phone',
    code: null,
    sourceDeviceId: null,
    exposures: [{ ...streams[0].exposures[1], id: madeId(32) }]
  }
];

/** Serves the shows, and takes every write to them. Before the studio is opened. */
export async function serveShows(page: Page, { stage = false, pictures = stage }: ShowOptions = {}): Promise<Shows> {
  if (pictures) await withCameras(page);
  const world = await World.over(page);
  const [show, { shows }, { streams }, { exposures }] = await Promise.all([
    World.read(`/shows/${SHOW}`, 2),
    World.read('/shows', 2),
    World.read('/streams', 2),
    World.read('/streams/live')
  ]);
  for (const each of show.lineup) each.code = CODES.get(each.streamId);
  for (const each of streams) each.code = CODES.get(each.id);
  for (const each of show.lineup) Object.assign(each, { volumeDb: 0, muted: false });
  const own: Shows = {
    world,
    show,
    shows,
    streams: withPhone(streams),
    frames: [2, 3, 4, 5, 6].map(slots => ({
      slots,
      frame: 'default',
      url: assetOf(`frames/frame-${slots}-cams.png`)
    })),
    live: new Set([...show.lineup.map(({ streamId }: Json) => streamId), STREAMS.phone]),
    compose: () => Promise.resolve()
  };
  all.set(page, own);
  await serveReads(page, own, exposures);
  takeWrites(own);
  if (pictures) await page.addInitScript(stand, Object.fromEntries(own.streams.map(({ id, name }) => [id, name])));
  if (stage) await follow(page, own);
  return own;
}

/** What a layer is called unless it is given a name. */
const LAYER_NAMES = new Map([
  ['clock', 'Clock'],
  ['web', 'Web page'],
  [null, 'Vignette stream']
]);

/** What each write does to the show, as the API does it. */
function takeWrites(own: Shows) {
  const { world, show } = own;
  const listed = (id: string) => own.shows.find(each => each.id === id);
  const count = () => {
    show.lineup.sort((a: Json, b: Json) => (a.position ?? 99) - (b.position ?? 99));
    let position = 0;
    for (const each of show.lineup) each.position = each.absence === null ? (position += 1) : null;
    return { lineup: show.lineup, addable: show.addable };
  };
  const streamOf = (id: string) => own.streams.find(each => each.id === id);
  world.on('POST', /^\/shows$/u, ({ name }) => {
    const made = { id: madeId(33), name, createdAt: MADE, outputs: [] };
    own.shows = [...own.shows, made];
    world.serve(`/shows/${made.id}`, () => ({ ...show, ...made, layers: [], slots: 0, unreachable: [] }));
    world.serve(`/shows/${made.id}/frames`, () => ({ frames: own.frames }));
    return made;
  });
  world.on('PATCH', /^\/shows\/([^/]+)$/u, ({ name }, [id]) => Object.assign(listed(id), { name }));
  world.on('DELETE', /^\/shows\/([^/]+)$/u, (_, [id]) => {
    own.shows = own.shows.filter(each => each.id !== id);
  });
  world.on('PATCH', /^\/shows\/[^/]+\/controls$/u, body => {
    Object.assign(show, body);
    const armed = show.takeoverStreamId;
    if (armed === null) Object.assign(show, { takeoverLive: false, takeoverMix: null });
    else if (show.takeoverMix?.streamId !== armed) {
      const { name, code } = streamOf(armed);
      const mix = { volumeDb: 0, muted: false, syncOffsetMs: 0, audioStreamId: null };
      show.takeoverMix = { streamId: armed, name, code, ...mix };
    }
    return show;
  });
  world.on('POST', /^\/shows\/[^/]+\/lineup\/swap$/u, ({ a, b }) => {
    const [first, second] = [a, b].map(({ streamId }) => show.lineup.find((each: Json) => each.streamId === streamId));
    [first.position, second.position] = [second.position, first.position];
    return count();
  });
  world.on('POST', /^\/shows\/[^/]+\/lineup\/remove$/u, ({ stream: { streamId } }) => {
    const { name, code } = streamOf(streamId);
    show.lineup = show.lineup.filter((each: Json) => each.streamId !== streamId);
    show.addable = [...show.addable, { streamId, name, code, source: 'camera', state: 'ready' }];
    return count();
  });
  world.on('POST', /^\/shows\/[^/]+\/lineup\/add$/u, ({ streamId }) => {
    const { name, code } = streamOf(streamId);
    const mix = { volumeDb: 0, muted: false, syncOffsetMs: 0, audioStreamId: null };
    show.lineup = [...show.lineup, { streamId, name, code, position: 98, absence: null, ...mix }];
    show.addable = show.addable.filter((each: Json) => each.streamId !== streamId);
    return count();
  });
  world.on('PATCH', /^\/shows\/[^/]+\/streams\/([^/]+)$/u, (body, [id]) => {
    const mixed = [...show.lineup, show.takeoverMix].find(each => each?.streamId === id);
    return Object.assign(mixed, body);
  });
  const layers = (next: Json[]) => {
    show.layers = next.map((layer, position) => ({ ...layer, position }));
    return { layers: show.layers };
  };
  world.on(
    'POST',
    /^\/shows\/[^/]+\/layers$/u,
    // complexity: a layer is of a composition or from elsewhere, and what isn't sent is null.
    ({ name, composition = null, params = null, url = null }) =>
      layers([
        ...show.layers,
        {
          id: madeId(34),
          name: name || LAYER_NAMES.get(composition),
          composition,
          params,
          url,
          enabled: true,
          position: 0
        }
      ])
  );
  world.on('PUT', /^\/shows\/[^/]+\/layers\/order$/u, ({ layerIds }) =>
    layers(layerIds.map((id: string) => show.layers.find((each: Json) => each.id === id)))
  );
  world.on('PATCH', /^\/shows\/[^/]+\/layers\/([^/]+)$/u, (body, [id]) =>
    layers(show.layers.map((each: Json) => (each.id === id ? { ...each, ...body } : each)))
  );
  world.on('DELETE', /^\/shows\/[^/]+\/layers\/([^/]+)$/u, (_, [id]) =>
    layers(show.layers.filter((each: Json) => each.id !== id))
  );
  world.on('PUT', /^\/shows\/[^/]+\/frames\/(\d)$/u, ({ frame, data }, [slots]) => {
    const urls = new Map([
      ['default', assetOf(`frames/frame-${slots}-cams.png`)],
      ['custom', `data:image/png;base64,${data}`]
    ]);
    own.frames = own.frames.map(each =>
      each.slots === Number(slots) ? { ...each, frame, url: urls.get(frame) ?? null } : each
    );
    return { frames: own.frames };
  });
}

/** What the show's controls are made of, for a film to show only what it uses. */
const CONTROLS = {
  layers: 'aside > section:nth-of-type(1) > :nth-child(1)',
  sound: 'aside > section:nth-of-type(1) > :nth-child(2)',
  layout: 'aside > section:nth-of-type(2) > :nth-child(1)',
  map: 'aside > section:nth-of-type(2) > :nth-child(2)',
  lineup: 'aside > section:nth-of-type(3) > *',
  prompt: 'aside > section:nth-of-type(4) > :not(:last-child)',
  takeover: 'aside > section:nth-of-type(4) > :last-child'
};
export type Control = keyof typeof CONTROLS;
export const control = (name: Control) => CONTROLS[name];
export const DESK = 'div:has(> aside[aria-label="Show controls"])';
export const STAGE = '[data-vignette-stage]';

export interface DeskOptions extends Pick<ShowOptions, 'pictures'> {
  /** The only controls there are, one over the other. */
  controls: Control[];
  /** How wide the show's stage is beside them, if it is there at all. */
  width?: number;
  /** Whether where the stage is with its streams is said under it. */
  status?: boolean;
  /** What else goes: what selectors of CSS's find, whenever it comes, and what Playwright's do now. */
  gone?: string[];
  away?: string[];
  /** Room kept under them for what the film adds. */
  below?: number;
  /** Changes the show before it is opened. */
  before?: (shows: Shows) => void;
}

/** Leaves of the desk only what a film uses, each control as wide as it is on a wider page. */
async function clear(page: Page, { controls, width, gone = [], status = false }: DeskOptions) {
  const names = Object.keys(CONTROLS).filter((name): name is Control => name in CONTROLS);
  const left = names.filter(name => !controls.includes(name)).map(name => CONTROLS[name]);
  if (width === undefined) left.push(`${DESK} > :not(aside)`);
  if (!status) left.push(`${DESK} > :not(aside) > p`);
  if (controls.length === 0) left.push(`${DESK} > aside`);
  // Those with nothing left in them would keep their room.
  const kept = new Set(controls.map(name => CONTROLS[name].split(' > ')[1]));
  const sections = [1, 2, 3, 4]
    .map(n => `section:nth-of-type(${n})`)
    .filter(section => !kept.has(section))
    .map(section => `aside > ${section}`);
  await without(page, ...left, ...sections, ...gone);
  const columns = [...(width === undefined ? [] : [`${width}px`]), ...(controls.length > 0 ? ['20rem'] : [])];
  // The window is narrower than the page has its controls beside the stage in, and each keeps its width there.
  await page.addStyleTag({
    content: `${DESK} { display: grid !important; width: max-content; margin: 0 auto; align-items: center !important; gap: 20px !important; grid-template-columns: ${columns.join(' ')} !important }
      [data-vignette-stack] { aspect-ratio: 16 / 9 }
      ${DESK} section { border: 0 !important; padding: 0 !important }
      ${DESK} > aside { gap: 12px }`
  });
}

/** Opens the show with only some of its controls, and its stage beside them if asked, in the middle of the window. */
export async function openDesk(page: Page, options: DeskOptions): Promise<Shows> {
  const { width, away = [], below = 0, before } = options;
  const shows = await serveShows(page, { stage: width !== undefined, pictures: options.pictures });
  if (before) {
    before(shows);
    await shows.compose();
  }
  await openStudio(page, `/shows/${SHOW}`, 'aside [aria-label="Layout"]');
  await clear(page, options);
  await putAway(page, away);
  await page.locator(DESK).evaluate(desk => {
    desk.setAttribute('data-film', 'kept');
    // Each side stays where it is now however the other grows, as it does at the top of the page.
    const { top } = desk.getBoundingClientRect();
    const sides = [...desk.children].filter((side): side is HTMLElement => side instanceof HTMLElement);
    const down = sides.map(side => side.getBoundingClientRect().top - top);
    for (const [i, side] of sides.entries())
      if (getComputedStyle(side).position !== 'absolute')
        side.style.cssText += `;align-self:start;margin-top:${down[i]}px`;
  });
  await page.waitForTimeout(100);
  await centre(page, below);
  return shows;
}

interface Desk extends DeskOptions, Pick<Film, 'covers' | 'start' | 'play'> {
  /** What else the film shows. */
  parts?: Part[];
  /** How tall its window is, for controls that need more. */
  tall?: number;
  noPointer?: boolean;
}

/** A film of some of the show's controls, with its stage beside them if they change it. */
export function desk(film: Desk): Film {
  const { covers, start, play, parts = [], tall = SMALL.height, noPointer, ...options } = film;
  return {
    app: 'studio',
    covers,
    viewport: { width: options.width ? 980 : SMALL.width, height: tall },
    start,
    staging: { ...ISOLATED, parts: [...ISOLATED.parts, ...parts], ...(noPointer && { noPointer }) },
    open: async page => {
      await openDesk(page, options);
    },
    play
  };
}

/** The API takes what was done, a moment later, and the show is composed again for its stage. */
export async function takes(stage: Stage, after = 0.3) {
  await stage.hold(after);
  await answer(stage.page);
  await showsOf(stage.page).compose();
}

/** Somebody else changes the show: its stage is sent it, and its controls read it again. */
export async function changes(stage: Stage, change: (shows: Shows) => void) {
  change(showsOf(stage.page));
  await showsOf(stage.page).compose();
}

/** Armed with the phone's stream, and with no layers over the grid. */
export const armed =
  (live: boolean) =>
  ({ show }: Shows) => {
    const mix = { volumeDb: 0, muted: false, syncOffsetMs: 0, audioStreamId: null };
    const takeoverMix = { streamId: STREAMS.phone, name: 'Field phone', code: null, ...mix };
    Object.assign(show, { layers: [], takeoverStreamId: STREAMS.phone, takeoverLive: live, takeoverMix });
  };
/** A layer more, over the clock. */
export const banner = ({ show }: Shows): void =>
  void show.layers.push({
    id: BANNER,
    name: 'Feeding time',
    position: 1,
    enabled: true,
    composition: 'web',
    params: { url: 'https://overlays.example/feeding' },
    url: null
  });

/** Puts what is kept in the middle of the window, with room for what the film adds under it. */
async function centre(page: Page, below: number) {
  const { height } = (await page.locator(marked('kept')).boundingBox())!;
  const tall = page.viewportSize()!.height;
  await bringTo(page, marked('kept'), (tall - height - below) / 2);
  await room(page, marked('kept'), { below });
}
