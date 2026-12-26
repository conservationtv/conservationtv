import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import type { Stage } from '../stage.ts';
import { openStudio, ORGANISATION, SHOW } from '../studio.ts';
import { serveShows } from '../studio-shows.ts';
import { TITLE, without } from '../studio-parts.ts';

export interface Pin {
  to: string;
  label: string;
  kind: string;
}

const pin = (path: string, label: string, kind: string): Pin => ({
  to: `/organisations/${ORGANISATION}${path}`,
  label,
  kind
});
export const PINS = [
  pin(`/shows/${SHOW}`, 'Night watch', 'show'),
  pin('/cameras/019e58c6-6179-7288-b752-9e9e23341d69', 'Badger overhead', 'camera'),
  pin('/streams/019e302c-a5eb-714e-b8ec-b51fc1dc31d9', 'Kestrel close-up', 'stream')
];

/** Has this browser have pages pinned. Before the studio is opened. */
export const pinned = (page: Page, pins = PINS) =>
  page.addInitScript(kept => localStorage.setItem('studio.pins', JSON.stringify(kept)), pins);

const EDIT = '[aria-label="Edit your pins"]';
const DONE = '[aria-label="Done editing your pins"]';
const RAIL = 'aside nav[aria-label="Main navigation"]';
const PINNED = `${RAIL} > :first-child`;
const pinOf = (name: string) => `${RAIL} li:has-text("${name}")`;

/** Waits for the rail to be as it was asked to be. */
async function settled(stage: Page, press: string) {
  await stage.locator(press).click();
  await stage.waitForTimeout(1000);
}

/** The rail of pins, over the foot it shares with the account, and the title of the page that makes way for it. */
const rail = (film: Pick<Film, 'covers' | 'play' | 'start'>, editing: boolean): Film => ({
  ...film,
  app: 'studio',
  viewport: { width: 800, height: 290 },
  staging: { parts: [{ at: RAIL }, { at: TITLE }], sheet: 14, nudge: [6, 6] },
  open: async page => {
    await pinned(page);
    await serveShows(page);
    await openStudio(page, `/shows/${SHOW}`, 'main header h1');
    if (editing) await settled(page, EDIT);
    await page.mouse.move(...film.start);
  }
});

/** The pins alone, being edited. */
const list = (film: Pick<Film, 'covers' | 'play' | 'start'>): Film => ({
  ...film,
  app: 'studio',
  viewport: { width: 800, height: 480 },
  staging: { parts: [{ at: PINNED }], sheet: 14, nudge: [6, 6] },
  open: async page => {
    await pinned(page);
    await serveShows(page);
    await openStudio(page, `/shows/${SHOW}`, 'main header h1');
    await without(page, `${RAIL} > :last-child`);
    await settled(page, EDIT);
  }
});

export const area: Area = {
  films: {
    'pins-open-editor': rail(
      {
        covers: ['pins-open-editor'],
        start: [120, 190],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(EDIT, { across: 0.6, down: 0.65, seconds: 0.8 });
          await stage.hold(1.8);
        }
      },
      false
    ),
    'pins-close-editor': rail(
      {
        covers: ['pins-close-editor'],
        start: [330, 190],
        play: async stage => {
          await stage.hold(0.5);
          await stage.click(DONE, { across: 0.6, down: 0.65, seconds: 0.7 });
          await stage.hold(1.6);
        }
      },
      true
    ),
    'pins-reorder': list({
      covers: ['pins-reorder'],
      start: [190, 170],
      play: async (stage: Stage) => {
        await stage.hold(0.4);
        const [x, y] = await stage.at(pinOf('Kestrel close-up'), 0.62, 0.6);
        await stage.move([x, y], 0.6);
        await stage.hold(0.2);
        await stage.grab();
        await stage.hold(0.15);
        await stage.move([x + 2, y - 76], 1);
        await stage.hold(0.35);
        await stage.up();
        await stage.hold(1.2);
      }
    }),
    'pins-remove': list({
      covers: ['pins-remove-in-editor'],
      start: [190, 170],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Unpin Badger overhead"]', { across: 0.6, down: 0.65, seconds: 0.7 });
        await stage.hold(1);
        await stage.click('[aria-label="Unpin Kestrel close-up"]', { across: 0.6, down: 0.65, seconds: 0.4 });
        await stage.hold(0.8);
        await stage.click('[aria-label="Unpin Night watch"]', { across: 0.6, down: 0.65, seconds: 0.4 });
        await stage.hold(1.3);
      }
    })
  }
};
