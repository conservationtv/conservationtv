import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import type { Stage } from '../stage.ts';
import { openStudio, ORGANISATION, SHOW } from '../studio.ts';
import {
  ALERT,
  bringTo,
  DIALOG,
  isolate,
  ISOLATED,
  mark,
  marked,
  MENU,
  OPENED,
  putAway,
  readAhead,
  retype,
  room,
  SAID,
  SMALL,
  TITLE,
  without
} from '../studio-parts.ts';
import { OUTPUT } from '../studio-outputs.ts';
import { control, serveShows, takes } from '../studio-shows.ts';
import { answer, madeId } from '../studio-world.ts';

const press = { across: 0.8, down: 0.75 };
const row = (name: string) => `[data-slot="item"]:has-text("${name}")`;
const section = (title: string) => `section:has(h2:text-is("${title}"))`;
/** Every show of the list, and only there: a page of one has rows of its own. */
const ROWS = 'main [role="list"] > a[data-slot="item"][href*="/shows/"]';
/** On a show's page, all but its title. */
const ELSEWHERE = ['div:has(> aside)', 'section'].map(part => `main div:has(> div > aside) > ${part}`);
/** What a show's page has over its controls, kept from a film that ends by opening one. */
const BELOW = [...ELSEWHERE, 'main:has(aside) [data-slot="spinner"]'];
const PIN = 'main header button[aria-label^="Pin "], main header button[aria-label^="Unpin "]';

/** The show's page with its stage and the card of one layout's frame beside it, and nothing else. */
async function openFrame(page: Page) {
  const shows = await serveShows(page, { stage: true });
  shows.show.layers = [];
  await shows.compose();
  await openStudio(page, `/shows/${SHOW}`, '[aria-label="Frame for 4 cameras"]');
  const all = 'div:has(> div > aside)';
  const frames = 'section:has([aria-label^="Frame for"])';
  await without(
    page,
    `main ${all} > :not(div:has(> aside)):not(${frames})`,
    `${frames} > :first-child`,
    `${frames} > div:last-child > div:not(:has([aria-label="Frame for 4 cameras"]))`,
    'main aside',
    'div:has(> [data-vignette-stack]) > button',
    'main div:has(> div > [data-vignette-stack]) > p'
  );
  await page.addStyleTag({
    content: `main ${all} { flex-direction: row !important; align-items: center; justify-content: center; gap: 24px !important }
      main div:has(> aside) { display: block !important; width: 380px }
      ${frames} { width: 230px }
      ${frames} > div:last-child { grid-template-columns: 1fr !important }`
  });
  await mark(page, `main ${all}`, 'kept');
  await isolate(page, marked('kept'));
  await room(page, '[aria-label="Frame for 4 cameras"]', { below: 130 });
}

const frames = (covers: string[], play: (stage: Stage) => Promise<void>): Film => ({
  app: 'studio',
  covers,
  viewport: SMALL,
  start: [560, 440],
  staging: {
    ...ISOLATED,
    parts: [
      { at: 'main div:has(> aside)' },
      { at: 'section:has([aria-label^="Frame for"])' },
      { at: marked('room') },
      ...OPENED
    ]
  },
  open: openFrame,
  play
});

const MENU_BUTTON = '[aria-label="Frame for 4 cameras"]';
const choice = (label: string) => `${MENU} [data-slot="dropdown-menu-item"]:has-text("${label}")`;

export const area: Area = {
  films: {
    'slot-drag': {
      covers: ['layout-slot-drag', 'getstarted-layout-swap'],
      app: 'studio',
      viewport: { width: 1440, height: 900 },
      start: [1010, 470],
      staging: {
        parts: [{ at: '[aria-label="What is on screen, by slot"] [data-drop-kind="slot"]' }, { at: '.lineup-ghost' }],
        sheet: 18,
        closest: 3.7,
        nudge: [22, 20]
      },
      open: async page => {
        // The studio shows a swap at once and keeps it when the API answers, which this world's doesn't.
        await page.route(/lineup\/swap|swap/u, () => new Promise(() => undefined));
        await openStudio(page, `/shows/${SHOW}`, '[aria-label="What is on screen, by slot"]');
      },
      play: async stage => {
        const slot = (index: number) => `[aria-label^="Slot ${index}:"]`;
        await stage.hold(0.3);
        await stage.move(await stage.at(slot(1), 0.55, 0.55), 0.6);
        await stage.hold(0.15);
        await stage.grab();
        await stage.hold(0.12);
        await stage.move(await stage.at(slot(4), 0.45, 0.5), 1);
        await stage.hold(0.45);
        await stage.up();
        await stage.hold(1.1);
      }
    },
    'shows-arrive': {
      covers: ['shows-list', 'shell-page-loading'],
      app: 'studio',
      viewport: SMALL,
      start: [560, 360],
      staging: {
        sheetAll: true,
        parts: [{ at: TITLE }, { at: ROWS }, { at: 'main [data-slot="spinner"]' }],
        sheet: 18,
        nudge: [6, 6]
      },
      open: async page => {
        const { world } = await serveShows(page);
        world.wait('/shows');
        await openStudio(page, '/shows', 'h1:text-is("Shows")');
        await without(page, SAID, ...BELOW);
      },
      play: async stage => {
        await stage.hold(1.2);
        await answer(stage.page);
        await stage.hold(0.9);
        await stage.move(await stage.at(row('Live from the sanctuary'), 0.4, 0.7), 0.6);
        await stage.hold(0.35);
        await stage.click(row('Night watch'), { across: 0.45, down: 0.75, seconds: 0.5 });
        await stage.hold(1.4);
      }
    },
    'show-new': {
      covers: ['show-new'],
      app: 'studio',
      viewport: SMALL,
      start: [420, 160],
      staging: { parts: [{ at: TITLE }, { at: marked('new') }, ...OPENED], sheet: 18, nudge: [6, 6] },
      open: async page => {
        await serveShows(page);
        await openStudio(page, '/shows', row('Night watch'));
        await without(page, SAID, ROWS, ...BELOW);
        await mark(page, 'a:has-text("New show")', 'new');
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('a:has-text("New show")', { ...press, seconds: 0.8 });
        await stage.hold(0.5);
        await stage.click(`${DIALOG} input`, { across: 0.6, down: 0.7, seconds: 0.5 });
        await stage.type('Waterhole, evenings', 0.05);
        await stage.hold(0.2);
        await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.5 });
        await stage.hold(0.6);
        await answer(stage.page);
        await stage.hold(1.6);
      }
    },
    'show-rename': {
      covers: ['show-rename'],
      app: 'studio',
      viewport: SMALL,
      start: [440, 372],
      staging: { ...ISOLATED, parts: [{ at: TITLE }, ...ISOLATED.parts] },
      open: async page => {
        await serveShows(page);
        await openStudio(page, `/shows/${SHOW}`, 'button:text-is("Rename")');
        await isolate(page, 'main dl > div:has(button)', {
          gone: [
            'main dl > div:not(:has(button))',
            'main div:has(> div > aside) > section:not(:has(dl))',
            'main div:has(> aside)'
          ]
        });
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('button:text-is("Rename")', { ...press, seconds: 0.7 });
        await stage.hold(0.6);
        await retype(stage, `${DIALOG} input`, 'Badgers after dark', 0.05);
        await stage.hold(0.2);
        await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.5 });
        await stage.hold(0.6);
        await answer(stage.page);
        await stage.hold(1.4);
      }
    },
    'show-delete': {
      covers: ['show-delete'],
      app: 'studio',
      viewport: SMALL,
      start: [440, 360],
      staging: { sheetAll: true, ...ISOLATED, parts: [{ at: TITLE }, { at: ROWS }, ...ISOLATED.parts] },
      open: async page => {
        await serveShows(page);
        await openStudio(page, `/shows/${SHOW}`, 'button:text-is("Delete show")');
        await isolate(page, section('Delete this show'), {
          gone: [
            'main div:has(> aside)',
            'main div:has(> div > aside) > section:not(:last-child)',
            'main div:has(> div > aside) > header'
          ],
          below: 60
        });
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('button:text-is("Delete show")', { ...press, seconds: 0.8 });
        await stage.hold(0.9);
        await stage.click(`${ALERT} button:text-is("Delete")`, { ...press, seconds: 0.6 });
        await stage.hold(0.6);
        await answer(stage.page);
        await stage.hold(1.5);
      }
    },
    'show-not-found': {
      covers: ['show-not-found'],
      app: 'studio',
      viewport: SMALL,
      start: [470, 400],
      staging: {
        sheetAll: true,
        parts: [{ at: 'main [data-slot="empty"]' }, { at: 'main [data-slot="spinner"]' }],
        sheet: 18,
        noPointer: true
      },
      open: async page => {
        const { world } = await serveShows(page);
        world.wait('/shows');
        await openStudio(page, `/shows/${madeId(40)}`, 'main [data-slot="spinner"]');
      },
      play: async stage => {
        await stage.hold(0.7);
        await answer(stage.page);
        await stage.hold(2.4);
      }
    },
    'show-pin': {
      covers: ['show-pin', 'pins-pin-page'],
      app: 'studio',
      viewport: SMALL,
      start: [420, 200],
      staging: { parts: [{ at: 'main header:has(h1)' }, { at: 'aside nav li' }, ...OPENED], sheet: 18, nudge: [6, 6] },
      open: async page => {
        await serveShows(page);
        await openStudio(page, `/shows/${SHOW}`, 'main header h1');
        await page.addStyleTag({
          content:
            'main header:has(h1) { width: fit-content; flex-flow: row nowrap !important; align-items: center !important; justify-content: flex-start !important; gap: 16px !important }'
        });
        await page.waitForTimeout(100);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at(PIN, 0.6, 0.65), 0.7);
        await stage.hold(0.7);
        await stage.press();
        await stage.hold(1);
        const [x, y] = await stage.at(PIN, 0.6, 0.65);
        await stage.move([x + 40, y + 50], 0.4);
        await stage.move([x, y], 0.5);
        await stage.hold(0.8);
        await stage.press();
        await stage.hold(1.2);
      }
    },
    'show-outputs-links': {
      covers: ['show-outputs-links'],
      app: 'studio',
      viewport: SMALL,
      start: [440, 270],
      staging: { sheetAll: true, ...ISOLATED, parts: [{ at: TITLE }, ...ISOLATED.parts] },
      open: async page => {
        await serveShows(page);
        await openStudio(page, `/shows/${SHOW}`, 'h2:text-is("Going out through")');
        const output = `/organisations/${ORGANISATION}/outputs/${OUTPUT}`;
        await readAhead(page, output, 'h2:text-is("Going out")', 'h2:text-is("Going out through")');
        await without(
          page,
          SAID,
          'main div:has(> aside)',
          'main div:has(> div > aside) > header',
          'main [data-slot="page-tabs-bar"]',
          'main [data-slot="page-tabs-bar"] ~ *'
        );
        await mark(page, section('Going out through'), 'kept');
        // Where the title of the page it opens comes.
        await bringTo(page, marked('kept'), 120);
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.move(await stage.at(`${marked('kept')} a[data-slot="item"]`, 0.45, 0.7), 0.7);
        await stage.hold(0.5);
        await stage.press();
        await stage.hold(1.5);
      }
    },
    'show-desk-mobile': {
      covers: ['show-desk-mobile'],
      app: 'studio',
      viewport: { width: 390, height: 620 },
      start: [200, 560],
      staging: { parts: [{ at: 'main div:has(> aside)' }, { at: marked('room') }], sheet: 18, noPointer: true },
      open: async page => {
        const shows = await serveShows(page, { stage: true });
        shows.show.layers = [];
        await shows.compose();
        await openStudio(page, `/shows/${SHOW}`, 'aside [aria-label="Layout"]');
        await without(
          page,
          ...(['layers', 'sound', 'lineup', 'takeover'] as const).map(control),
          'main aside > section:nth-of-type(n + 3)',
          'main aside > section:first-child',
          'div:has(> [data-vignette-stack]) > button',
          'main div:has(> div > [data-vignette-stack]) > p'
        );
        await putAway(page, ['main header:has(h1)', 'main a:has-text("Shows")']);
        await page.addStyleTag({ content: 'main aside > section { border: 0 !important }' });
      },
      play: async stage => {
        const slot = (n: number) => `[aria-label^="Slot ${n}:"]`;
        await stage.hold(0.8);
        await stage.click(slot(1), { seconds: 0.4 });
        await stage.hold(1);
        await stage.click(slot(4), { seconds: 0.5 });
        await takes(stage);
        await stage.hold(1.6);
      }
    },
    'frame-choose': frames(['frame-choose', 'getstarted-frame-menu'], async stage => {
      await stage.hold(0.4);
      await stage.click(MENU_BUTTON, { across: 0.6, down: 0.7, seconds: 0.7 });
      await stage.hold(0.6);
      await stage.click(choice('No frame'), { across: 0.7, down: 0.65, seconds: 0.4 });
      await takes(stage, 0.45);
      await stage.hold(1.2);
      await stage.click(MENU_BUTTON, { across: 0.6, down: 0.7, seconds: 0.5 });
      await stage.hold(0.5);
      await stage.click(choice('Default frame'), { across: 0.7, down: 0.65, seconds: 0.4 });
      await takes(stage, 0.45);
      await stage.hold(1.2);
    }),
    'frame-upload': frames(['frame-upload'], async stage => {
      // The system's own file picker isn't on the page: what is picked arrives as if from it.
      const picked = stage.page.waitForEvent('filechooser', { timeout: 60_000 });
      await stage.hold(0.4);
      await stage.click(MENU_BUTTON, { across: 0.6, down: 0.7, seconds: 0.7 });
      await stage.hold(0.6);
      await stage.click(choice('Upload a picture'), { across: 0.7, down: 0.65, seconds: 0.4 });
      const chooser = await picked;
      await stage.hold(0.7);
      await chooser.setFiles({ name: 'willow-frame.png', mimeType: 'image/png', buffer: await drawnFrame(stage.page) });
      await stage.page.waitForTimeout(300);
      await takes(stage, 0.7);
      await stage.hold(1.6);
    })
  }
};

/** A frame of a show's own for four cameras, drawn there and then: green bars about and between them. */
async function drawnFrame(page: Page): Promise<Buffer> {
  const url = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    [canvas.width, canvas.height] = [1280, 720];
    const draw = canvas.getContext('2d')!;
    draw.fillStyle = '#1f6f5c';
    draw.fillRect(0, 0, 1280, 720);
    draw.globalCompositeOperation = 'destination-out';
    for (const [x, y] of [
      [22, 22],
      [651, 22],
      [22, 371],
      [651, 371]
    ]) {
      draw.beginPath();
      draw.roundRect(x, y, 607, 327, 34);
      draw.fill();
    }
    return canvas.toDataURL('image/png');
  });
  return Buffer.from(url.split(',')[1], 'base64');
}
