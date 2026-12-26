import type { Page } from 'playwright';
import { inside, windowBeside, type Beside } from '../beside.ts';
import { CAMERAS, deckPart, onlyOnDeck, openCamera, stillOf, type DeckPart, type Neighbour } from '../cameras.ts';
import type { Area, Film } from '../film.ts';
import { press } from '../isolated.ts';
import { openSimulator, simulatorCamera, type World } from '../simulator.ts';
import type { Stage } from '../stage.ts';
import { DIALOG, dialogsOver, PAGE, without } from '../studio-parts.ts';
import { FORM_ROWS, hears, inDialog, narrow, NO_CHART, NOT_USED, openCameras, send } from './studio-cameras.ts';

// The simulator and the studio, whose cameras the simulator's then are: only what takes part of either.

/** Where the simulator's computer is on the network, once it shares its cameras there. */
const ADDRESS = '192.168.4.20';
const CARD = 'section.bg-card';
const TITLE = `${CARD} h2`;
const PICTURE = `${CARD} div:has(> img)`;
const DISCOVERY = `${CARD} [data-slot="collapsible-content"] div:has(> h3):last-of-type > div:not(:has(> code))`;
const SHARE = 'header > label';
/** A card's heading without what its buttons do, and its lines besides the ones a film is about. */
const BUTTONS = `${CARD} div.items-start > :is(button, [data-slot="switch"])`;
const STATUS = `${CARD} div.items-start > p`;
/** Where the studio's side of these is, for the simulator's to be beside it. */
const ANCHOR = `${DIALOG}, ${PAGE}:has(article), ${deckPart('picture')}`;
const REACH = `${CARD} div:has(> div > code):not(:has(h3))`;

/** Has a card's title go under its picture. */
const UNDER = `${CARD} > div:first-child { flex-direction: column !important }`;

const at = (address: string, port: number) => ({
  rtsp: `rtsp://${address}:${port + 10_474}/axis-media/media.amp`,
  mjpeg: `http://${address}:${port}/axis-cgi/mjpg/video.cgi`,
  snapshot: `http://${address}:${port}/axis-cgi/jpg/image.cgi`,
  ptz: `http://${address}:${port}/axis-cgi/com/ptz.cgi`
});

/** One of the simulator's cameras, and how an agent hears of it. */
const OTTERS = simulatorCamera(0, 'Otter holt', '~/scenes/otter');
const OWLS = simulatorCamera(1, 'Barn owl box', '~/scenes/owl');
const heard = (id: number, name: string): Neighbour => ({
  kind: 'axis',
  address: ADDRESS,
  webUrl: `http://${ADDRESS}:${8080 + id}/`,
  name,
  model: 'AXIS SIM-PTZ',
  serialNumber: `ACCC8E0000${10 + id}`,
  rtspPort: 18_554 + id,
  via: ['bonjour'],
  seenAt: '2026-06-01T10:29:00.000Z'
});
const HEARD = [heard(0, 'Otter holt'), heard(1, 'Barn owl box')];

interface Simulator {
  world: World;
  placed: Beside;
  parts: string[];
  /** What of its window is left out. */
  gone: string[];
  /** How else what is left of it is laid out. */
  style?: string;
  /** The studio's cameras its own look the same way as, by its cameras' numbers. */
  looks?: Record<number, string>;
}

/** A film of the studio's with the simulator's window beside it, its cameras' pictures the same as they are there. */
const besideSimulator = (
  film: Film,
  { world, placed, parts, gone, style = '', looks = { 0: 'Otter holt' } }: Simulator
): Film => ({
  ...film,
  beside: 'simulator',
  staging: { ...film.staging, parts: [...film.staging.parts, ...parts.map(part => ({ at: part, in: 'app' }))] },
  open: async page => {
    await film.open(page);
    const window = await windowBeside(page, placed);
    await openSimulator(page, { ...world, scans: [] }, window);
    // After the simulator's own, so it goes before them.
    await page.route(/\/film\/day-\d+\.svg/u, async route => {
      const name = looks[Number(/day-(\d+)/u.exec(route.request().url())![1])];
      const view = await page.evaluate(name => globalThis.filmCameras.get(name), name ?? '').catch(() => undefined);
      return view ? route.fulfill({ contentType: 'image/svg+xml', body: stillOf(view) }) : route.fallback();
    });
    if (parts.includes(DISCOVERY))
      for (const more of await window.locator(`${CARD} [data-slot="collapsible-trigger"]`).all()) await more.click();
    await window.addStyleTag({ content: `${gone.join(', ')} { display: none !important } ${style}` });
    // Until the next picture its card asks for.
    await page.waitForTimeout(2400);
  }
});

/** The dialog that adds a camera over the page of them, both as narrow as they can be. */
async function openAdding(page: Page, ...hidden: string[]) {
  await openCameras(page, [CAMERAS.capybara]);
  await page.addStyleTag({
    content: `${narrow(320)} ${NO_CHART} ${NOT_USED} ${PAGE} > header > :first-child { display: none !important }`
  });
  await without(page, FORM_ROWS.words, FORM_ROWS.network, FORM_ROWS.credentials, ...hidden);
  await dialogsOver(page, PAGE);
}
const openDialog = (page: Page) => page.locator('a:has-text("Add camera")').dispatchEvent('click');

/** What the simulator's app answers with gets there, and any picture it names. */
const settle = ({ page }: Stage) => page.waitForTimeout(120);

/** Holds, letting each picture the simulator's card asks for come as it does. */
async function hold(stage: Stage, seconds: number) {
  for (let left = seconds; left > 0; left -= 0.1) {
    await stage.hold(0.1);
    await stage.page.waitForTimeout(25);
  }
}

const STUDIO = { app: 'studio' as const, viewport: { width: 1180, height: 620 } };
const PARTS: DeckPart[] = ['picture', 'stick', 'zoom'];

export const area: Area = {
  films: {
    'simulator-found': besideSimulator(
      {
        ...STUDIO,
        covers: ['cross-simulator-found'],
        start: [760, 260],
        staging: { parts: [{ at: `${PAGE} > header > :last-child` }, { at: DIALOG }] },
        open: async page => {
          await openAdding(
            page,
            `${PAGE} article`,
            FORM_ROWS.edges,
            `${DIALOG} [data-slot="field-group"] > :nth-child(n + 2)`
          );
          await hears(page, HEARD, 1500);
        },
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(inside('app', 'header [data-slot="switch"]'), { across: 0.7, down: 0.7, seconds: 0.8 });
          for (let i = 0; i < 5; i++) {
            await stage.hold(0.3);
            await settle(stage);
          }
          await stage.click('a:has-text("Add camera")', { ...press, seconds: 0.9 });
          await stage.hold(0.3);
          // Clear of what is then listed there.
          const [x, y] = await stage.at(inside('app', SHARE));
          await stage.move([x - 40, y + 172], 0.8);
          await stage.hold(1);
          await stage.hold(1.9);
        }
      },
      {
        world: { cameras: [OTTERS, OWLS], starting: 500 },
        placed: { of: ANCHOR, by: [440, 0], width: 380, height: 420 },
        parts: [SHARE, TITLE, STATUS, DISCOVERY],
        gone: [
          'header > :not(label)',
          BUTTONS,
          `${CARD} h2 + p`,
          `${CARD} > div:first-child > :first-child`,
          `${CARD} div.items-start ~ *`,
          `${CARD} [data-slot="collapsible-trigger"]`,
          `${CARD} [data-slot="collapsible-content"] div:has(> h3):not(:last-of-type)`,
          `${CARD} h3, ${CARD} h3 ~ div:has(> code)`,
          `${CARD} h3 ~ div > :nth-child(3)`
        ]
      }
    ),
    'simulator-camera-added': besideSimulator(
      {
        ...STUDIO,
        covers: ['cross-simulator-add-camera'],
        start: [560, 420],
        staging: { parts: [{ at: DIALOG }, { at: `${PAGE} article:last-of-type` }] },
        open: async page => {
          await openAdding(page, `${PAGE} > header`, `${PAGE} article:not(:last-of-type)`);
          await hears(page, HEARD);
          await openDialog(page);
          await page.locator(inDialog('Resolutions')).fill('1280x720, 480x270');
          await page.locator(`${DIALOG} button[aria-pressed]`).first().waitFor();
        },
        play: async stage => {
          await stage.hold(0.6);
          await stage.click(`${DIALOG} button[aria-pressed]:has-text("Otter holt")`, { across: 0.8, seconds: 0.8 });
          await stage.hold(1.3);
          await send(stage, `${DIALOG} button:has-text("Add camera")`);
          await hold(stage, 2.4);
        }
      },
      {
        world: { cameras: [{ ...OTTERS, urls: at(ADDRESS, 8080) }], share: true, address: ADDRESS },
        placed: { of: ANCHOR, by: [440, 0], width: 380, height: 420 },
        parts: [TITLE, PICTURE],
        gone: ['header', BUTTONS, STATUS],
        style: UNDER
      }
    ),
    'simulator-moved-from-studio': besideSimulator(
      {
        ...STUDIO,
        covers: ['cross-simulator-ptz'],
        start: [430, 330],
        staging: { parts: PARTS.map(name => ({ at: deckPart(name) })) },
        open: async page => {
          await openCamera(page, CAMERAS.badger);
          await onlyOnDeck(page, PARTS, 400);
        },
        play: async stage => {
          const pad = '[aria-label^="Joystick"]';
          await hold(stage, 0.4);
          await stage.move(await stage.at(pad), 0.7);
          await stage.grab();
          await stage.move(await stage.at(pad, 0.84, 0.4), 0.6);
          await hold(stage, 1.6);
          await stage.move(await stage.at(pad, 0.2, 0.42), 0.7);
          await hold(stage, 2.2);
          await stage.up();
          await hold(stage, 2.4);
        }
      },
      {
        world: { cameras: [{ ...OTTERS, title: 'Badger overhead' }] },
        placed: { of: ANCHOR, by: [440, 0], width: 380, height: 420 },
        parts: [TITLE, PICTURE],
        gone: ['header', BUTTONS, STATUS],
        style: UNDER,
        looks: { 0: 'Badger overhead' }
      }
    ),
    'simulator-address-pasted': besideSimulator(
      {
        ...STUDIO,
        covers: ['cross-simulator-address'],
        start: [720, 330],
        staging: { parts: [{ at: DIALOG }, { at: `${PAGE} article:last-of-type` }] },
        open: async page => {
          await openAdding(page, `${PAGE} > header`, `${PAGE} article:not(:last-of-type)`, FORM_ROWS.found);
          await openDialog(page);
          await page.locator(inDialog('Name')).fill('Otter holt');
          await page.locator(inDialog('Resolutions')).fill('1280x720, 480x270');
        },
        play: async stage => {
          await stage.hold(0.5);
          await stage.click(inside('app', '[aria-label="Copy the address"]'), { ...press, seconds: 0.8 });
          await stage.hold(0.6);
          await stage.click(inDialog('Web address'), { across: 0.7, down: 0.65, seconds: 0.9 });
          await stage.hold(0.35);
          // The simulator copies the host and port alone, and the studio asks for the whole web address.
          for (const key of 'http://') {
            await stage.page.keyboard.type(key);
            await stage.hold(0.07);
          }
          await stage.hold(0.3);
          // Pasted, all at once.
          await stage.page.keyboard.insertText(`${ADDRESS}:8080`);
          await stage.hold(0.9);
          await send(stage, `${DIALOG} button:has-text("Add camera")`);
          await stage.hold(2);
        }
      },
      {
        world: { cameras: [{ ...OTTERS, urls: at(ADDRESS, 8080) }], share: true, address: ADDRESS },
        placed: { of: ANCHOR, by: [440, 0], width: 380, height: 420 },
        parts: [TITLE, REACH],
        gone: ['header', BUTTONS, STATUS, `${CARD} > div:first-child > :first-child`, `${REACH} > :last-child`]
      }
    )
  }
};
