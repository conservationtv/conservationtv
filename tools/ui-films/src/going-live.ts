import type { Page } from 'playwright';
import { STILLS } from './cameras.ts';
import { openStudio } from './studio.ts';
import { answer, madeId, World } from './studio-world.ts';

// Going live from the browser, with no camera, screen or relay: what the browser is asked for is a drawn picture, and
// the library that publishes it dials a relay that is the film's, to come and go as it says.

const STREAM_ID = madeId(60);

/** What a person shares of their screen: a window with a map in it, on a desktop. */
const SCREEN = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
  <rect width="1280" height="720" fill="#35586b"/><path d="M0 520Q340 380 700 500T1280 430V720H0Z" fill="#28465a"/>
  <rect x="150" y="70" width="980" height="560" rx="14" fill="#f6f5f1"/><path d="M150 118H1130V84a14 14 0 0 0-14-14H164a14 14 0 0 0-14 14Z" fill="#dedcd4"/>
  <circle cx="176" cy="94" r="7" fill="#c9685a"/><circle cx="200" cy="94" r="7" fill="#d9a94e"/><circle cx="224" cy="94" r="7" fill="#6fa36a"/>
  <rect x="150" y="118" width="250" height="512" fill="#eceae3"/>
  <g fill="#c3c0b4"><rect x="180" y="200" width="150" height="12" rx="6"/><rect x="180" y="240" width="180" height="12" rx="6"/><rect x="180" y="280" width="130" height="12" rx="6"/><rect x="180" y="320" width="165" height="12" rx="6"/></g>
  <rect x="180" y="150" width="120" height="20" rx="6" fill="#6b7f63"/>
  <path d="M400 118H1130V630H400Z" fill="#dfe6d3"/><path d="M400 470Q560 400 700 470T1130 380V500Q900 590 720 540T400 590Z" fill="#a9cbd8"/>
  <path d="M480 118Q560 260 720 300T1130 260" fill="none" stroke="#fff" stroke-width="14"/><path d="M720 300Q700 380 760 470" fill="none" stroke="#fff" stroke-width="10"/>
  <g fill="#9dbb8b"><circle cx="560" cy="340" r="46"/><circle cx="620" cy="370" r="34"/><circle cx="940" cy="190" r="50"/><circle cx="1010" cy="210" r="36"/></g>
  <g fill="#c9685a" stroke="#fff" stroke-width="5"><circle cx="720" cy="300" r="15"/><circle cx="880" cy="282" r="15"/><circle cx="760" cy="470" r="15"/></g>
</svg>`;

interface Drawn {
  /** What each camera sees, by its device's ID, and the screen's picture as `screen`. */
  pictures: Record<string, string>;
  devices: Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>[];
}

/** What the app asks for a camera with: one of them, or whichever the browser chooses. */
interface Asked {
  video: Partial<Record<'deviceId', ConstrainDOMStringParameters & Record<'exact', string>>>;
}

declare global {
  /** What the browser refuses the camera with, by the name browsers give it. */
  var filmRefusal: string | undefined;
  /** Whether the relay can be reached, which the page is told of a moment later. */
  var filmRelay: ((reached: boolean) => void) | undefined;
}

/** Runs in the page, before the app: its cameras, microphones and screen. */
function installDevices({ pictures, devices }: Drawn) {
  const shown = async (name: string) => {
    if (globalThis.filmRefusal) throw new DOMException('Refused', globalThis.filmRefusal);
    const image = new Image();
    image.src = `data:image/svg+xml,${encodeURIComponent(pictures[name])}`;
    await image.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 });
    const context = canvas.getContext('2d')!;
    const media = canvas.captureStream();
    context.drawImage(image, 0, 0, 1280, 720);
    return media;
  };
  const [{ deviceId: usual }] = devices;
  Object.assign(navigator.mediaDevices, {
    enumerateDevices: async () => devices,
    getDisplayMedia: () => shown('screen'),
    getUserMedia: ({ video }: Asked) => shown(video.deviceId?.exact ?? usual)
  });
}

/** Stands for the module that says what a browser can publish: all of it. */
const SUPPORT = `export const isSupported = async () => ({
  webtransport: 'full',
  video: { capture: 'full', encoding: { h264: { hardware: true, software: true } } },
  audio: { capture: true, encoding: { opus: 'full', aac: true } }
});`;

/** Stands for the library that publishes: it sends nothing, and its links are up while the film's relay is. */
const PUBLISH = `
class Signal {
  constructor(value) { this.value = value; this.heard = new Set(); }
  peek() { return this.value; }
  set(value) { this.value = value; for (const hear of [...this.heard]) hear(); }
}
class Effect {
  run(body) { const again = () => this.closed || body({ get: signal => (signal.heard.add(again), signal.peek()) }); again(); }
  computed() { return new Signal(undefined); }
  close() { this.closed = true; }
}
class Connection {
  constructor({ url }) {
    this.url = new Signal(url);
    this.status = new Signal('connecting');
    for (const name of ['error', 'allocator', 'probe', 'sample', 'enabled']) this[name] = new Signal(undefined);
    globalThis.filmRelay = reached => this.status.set(reached ? 'connected' : 'disconnected');
    setTimeout(() => this.status.set('connected'), 900);
  }
  close() {}
}
class Quiet { consume() {} close() {} }
export const Signals = { Signal, Effect };
export const Net = { Connection, Origin: { Producer: Quiet }, Path: { from: path => path } };
export const Broadcast = Quiet;
const track = () => ({ configure() {}, write() {}, cut() {}, close() {} });
export const moqSink = () => ({ kind: 'encoded', video: track, audio: track });
`;

/** What a film of going live has the world be. */
export interface GoingLive {
  /** How many of its first tries to reach conservation.tv fail. */
  failing?: number;
  /** What the browser refuses the camera with. */
  refusal?: string;
}

/** The studio's side of a take: whether it sees the stream live, which it is asked every few seconds. */
interface Seen {
  live: boolean;
}
const seen = new WeakMap<Page, Seen>();
export const seeLive = (page: Page, live = true) => Object.assign(seen.get(page)!, { live });

/** Opens the page to go live from. */
export async function openGoingLive(page: Page, { failing = 0, refusal }: GoingLive = {}) {
  const world = await World.over(page);
  const studio: Seen = { live: false };
  seen.set(page, studio);
  const drawn: Drawn = {
    pictures: { ...STILLS, screen: SCREEN },
    devices: [
      { kind: 'videoinput', deviceId: 'pond', label: 'Pond webcam' },
      { kind: 'videoinput', deviceId: 'trees', label: 'Tree-line webcam' },
      { kind: 'audioinput', deviceId: 'desk', label: 'Desk microphone' },
      { kind: 'audioinput', deviceId: 'field', label: 'Field recorder' }
    ]
  };
  await page.addInitScript(installDevices, drawn);
  if (refusal) await page.addInitScript(name => (globalThis.filmRefusal = name), refusal);
  for (const [name, body] of [
    ['support', SUPPORT],
    ['publish', PUBLISH],
    ['moq', PUBLISH]
  ])
    await page.route(new RegExp(`/assets/${name}-[^/]*\\.js$`, 'u'), route =>
      route.fulfill({ contentType: 'text/javascript', body })
    );
  world.serve('/streams/live', () => ({
    exposures: [
      { streamId: STREAM_ID, exposureId: madeId(61), gatewayId: 'conservationtv', broadcast: 'made-up', ...studio }
    ]
  }));
  world.on('PUT', /^\/streams\/personal/u, () => ({
    id: STREAM_ID,
    name: 'Film’s computer',
    code: null,
    sourceDeviceId: null,
    createdAt: '2026-05-31T09:12:00.000Z',
    exposures: [],
    recorders: []
  }));
  world.serve(`POST /streams/${STREAM_ID}/connections`, () => ({
    exposureId: madeId(61),
    gatewayId: 'conservationtv',
    connection: {
      protocol: 'moq',
      relay: 'https://relay.example',
      path: '/film',
      broadcast: 'made-up',
      token: 'token',
      expiresAt: '2026-06-01T11:30:00.000Z'
    }
  }));
  let left = failing;
  await page.route(/\/streams\/[^/]+\/connections$/u, route => {
    if (left === 0) return route.fallback();
    left -= 1;
    return route.fulfill({ status: 503, json: { error: 'unavailable', error_description: 'Try again' } });
  });
  await openStudio(page, '/live', 'main button:has-text("Turn on camera")');
}

/** Lets what was asked be answered, a little at a time, as each answer has the page ask for the next. */
export async function settle(page: Page, times = 4) {
  for (let n = 0; n < times; n++) await answer(page);
}
