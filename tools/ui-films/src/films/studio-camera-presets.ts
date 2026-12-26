import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import type { Stage, Staging } from '../stage.ts';
import { holdBack, letGo } from '../answers.ts';
import { allowed, CAMERAS, DECK, openKept, presetOf, PRESETS, type Preset } from '../cameras.ts';
import { answer } from '../studio-world.ts';
import { ALERT, DIALOG, MENU, OPENED, PANE, room, ROOM } from '../studio-parts.ts';

// A camera's saved positions, on its page, and the full-screen view it is operated from, with every other beside it.

const viewport = { width: 980, height: 960 };
const TILES = '[data-slot="tabs"] [data-slot="scroll-area"]:has([aria-label^="Go to "])';
const press = { across: 0.75, down: 0.7 };
const go = (name: string) => `[aria-label="Go to ${name}"]`;
const manage = (name: string) => `[aria-label="Manage ${name}"]`;
const item = (name: string) => `${MENU} [role="menuitem"]:has-text("${name}")`;

const openPresets = (presets: Preset[]) => async (page: Page) => {
  await openKept(page, `/cameras/${CAMERAS.badger}`, go(presets[0].name), { presets: { [CAMERAS.badger]: presets } });
};

/** The camera's picture with its presets under it. */
const onDeck: Staging = { parts: [{ at: DECK, as: 'card' }, ...OPENED], nudge: [3, 5], closest: 2.6 };
/** The presets alone, on a sheet of their own. */
const onTiles: Staging = { parts: [{ at: TILES }, { at: ROOM }, ...OPENED], sheet: 12, nudge: [3, 5] };

/** A film of the presets alone, with room for what opens around them. */
const tiles = (film: Pick<Film, 'covers' | 'play'>, presets = PRESETS): Film => ({
  app: 'studio',
  viewport,
  start: [700, 900],
  staging: onTiles,
  open: async page => {
    await openPresets(presets)(page);
    await room(page, TILES);
  },
  ...film
});

const deck = (film: Pick<Film, 'covers' | 'play'>, presets = PRESETS): Film => ({
  app: 'studio',
  viewport,
  start: [690, 470],
  staging: onDeck,
  open: openPresets(presets),
  ...film
});

/** Goes to a preset, whose button shows as the pointer comes, and opens its menu. */
async function openMenu(stage: Stage, name: string) {
  await stage.move(await stage.at(go(name), 0.5, 0.6), 0.7);
  await stage.hold(0.35);
  await stage.click(manage(name), { across: 0.6, down: 0.6, seconds: 0.35 });
  await stage.hold(0.6);
}

/** Presses what sends a dialog, waits on it a moment, and lets it through. */
async function send(stage: Stage, button: string) {
  await stage.click(button, press);
  await stage.hold(0.8);
  await answer(stage.page);
}

const CONTROLS = 'body > .fixed.inset-0:has(aside)';

/** The controls of the first of the cameras, with another's beside it to go to. */
const openControls = (page: Page) =>
  openKept(page, `/controls?camera=${CAMERAS.capybara}`, go('mud pool'), {
    presets: {
      [CAMERAS.capybara]: [
        presetOf(11, 'mud pool', 47, -3, 0.2),
        presetOf(12, 'bank', 38, -6, 0.5),
        presetOf(13, 'shelter', 55, 1, 0.65),
        presetOf(14, 'wide', 47, 0, 0)
      ],
      [CAMERAS.kestrel]: [
        presetOf(21, 'nest box', 107, 3, 0.35),
        presetOf(22, 'perch', 98, 1, 0.6),
        presetOf(23, 'meadow', 124, -4, 0.1),
        presetOf(24, 'old pine', 88, 2, 0.4),
        presetOf(25, 'gate', 135, -2, 0.7)
      ]
    }
  });

export const area: Area = {
  films: {
    'preset-go': deck({
      covers: ['preset-go'],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(go('pond'), { ...press, seconds: 0.8 });
        await stage.hold(2.2);
        await stage.click(go('feeder'), press);
        await stage.hold(2.6);
      }
    }),
    'preset-hover': tiles({
      covers: ['preset-hover'],
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at(go('sett'), 0.5, 0.6), 0.7);
        await stage.hold(1.3);
        await stage.move(await stage.at(go('far trees'), 0.5, 0.6), 0.5);
        await stage.hold(1.3);
        await stage.move([700, 900], 0.6);
        await stage.hold(0.6);
      }
    }),
    'preset-save': deck(
      {
        covers: ['preset-save'],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(`${DECK} button:has-text("Save position")`, press);
          await stage.look(DIALOG, -0.3);
          await stage.hold(0.9);
          await stage.type('home');
          await stage.hold(0.4);
          await send(stage, `${DIALOG} button:has-text("Save preset")`);
          await stage.look(DECK);
          // The preset first, and then what the camera sees from it.
          await stage.hold(1.1);
          await answer(stage.page);
          await stage.hold(1.5);
        }
      },
      PRESETS.slice(1)
    ),
    'preset-menu': tiles({
      covers: ['preset-menu'],
      play: async stage => {
        await stage.hold(0.4);
        await openMenu(stage, 'sett');
        await stage.move(await stage.at(item('Rename'), 0.5, 0.7), 0.4);
        await stage.hold(0.3);
        await stage.move(await stage.at(item('Delete'), 0.5, 0.7), 0.5);
        await stage.hold(0.6);
        await stage.page.keyboard.press('Escape');
        await stage.hold(1);
      }
    }),
    'preset-overwrite': deck({
      covers: ['preset-overwrite'],
      play: async stage => {
        await stage.hold(0.4);
        await openMenu(stage, 'pond');
        await stage.click(item('Set to current position'), { ...press, seconds: 0.4 });
        await stage.look(ALERT, -0.3);
        await stage.hold(1.2);
        await send(stage, `${ALERT} button:has-text("Replace")`);
        await stage.look(DECK);
        await stage.hold(0.9);
        await answer(stage.page);
        await stage.hold(1.5);
      }
    }),
    'preset-rename': deck({
      covers: ['preset-rename'],
      play: async stage => {
        await stage.hold(0.4);
        await openMenu(stage, 'sett');
        await stage.click(item('Rename'), { ...press, seconds: 0.4 });
        await stage.look(DIALOG, -0.3);
        await stage.hold(0.9);
        await stage.click(`${DIALOG} input`, { across: 0.4, down: 0.6 });
        await stage.page.locator(`${DIALOG} input`).selectText();
        await stage.hold(0.3);
        await stage.type('badger sett');
        await stage.hold(0.3);
        await send(stage, `${DIALOG} button:has-text("Save")`);
        await stage.look(DECK);
        await stage.hold(0.5);
        await stage.move(await stage.at(go('badger sett'), 0.5, 0.6), 0.7);
        await stage.hold(1.4);
      }
    }),
    'preset-remove-picture': tiles({
      covers: ['preset-remove-picture'],
      play: async stage => {
        await stage.hold(0.4);
        await openMenu(stage, 'sett');
        await stage.click(item('Remove thumbnail'), { ...press, seconds: 0.5 });
        await stage.hold(0.35);
        await answer(stage.page);
        await stage.hold(0.6);
        await stage.move([700, 900], 0.7);
        await stage.hold(1);
      }
    }),
    'preset-delete': deck({
      covers: ['preset-delete'],
      play: async stage => {
        await stage.hold(0.4);
        await openMenu(stage, 'pond');
        await stage.click(item('Delete'), { ...press, seconds: 0.5 });
        await stage.look(ALERT, -0.3);
        await stage.hold(1.1);
        await send(stage, `${ALERT} button:has-text("Delete")`);
        await stage.look(DECK);
        await stage.hold(1.8);
      }
    }),
    'preset-scroll': tiles(
      {
        covers: ['preset-scroll'],
        play: async stage => {
          await stage.hold(0.4);
          await stage.move(await stage.at(TILES, 0.55, 0.55), 0.6);
          await stage.hold(0.3);
          await stage.scroll(420, 1.4, 'right');
          await stage.hold(0.7);
          await stage.scroll(-420, 1.2, 'right');
          await stage.hold(0.8);
        }
      },
      [
        ...PRESETS,
        presetOf(7, 'gate', -40, 1, 0.3),
        presetOf(8, 'log pile', -30, -6, 0.7),
        presetOf(9, 'hollow', -8, -3, 0.5),
        presetOf(10, 'west bank', -58, -2, 0.25),
        presetOf(11, 'path', 62, -5, 0.15),
        presetOf(12, 'stream', 75, -6, 0.5),
        presetOf(13, 'skyline', 90, 5, 0.1),
        presetOf(14, 'fence', 110, -1, 0.55),
        presetOf(15, 'lone pine', 128, 2, 0.75),
        presetOf(16, 'clearing', 140, -4, 0.3)
      ]
    ),
    'controls-open': {
      app: 'studio',
      covers: ['camera-open-controls', 'controls-open'],
      viewport: { width: 1280, height: 720 },
      start: [760, 420],
      staging: {
        parts: [
          { at: PANE, as: 'card' },
          { at: CONTROLS, as: 'over' }
        ],
        nudge: [2, 4]
      },
      open: openPresets(PRESETS),
      play: async stage => {
        await stage.hold(0.6);
        await stage.click(`${PANE} a:has-text("Controls") >> nth=-1`, press);
        await stage.hold(2.6);
      }
    },
    'controls-swap': {
      app: 'studio',
      covers: ['controls-swap'],
      viewport: { width: 1280, height: 720 },
      start: [700, 420],
      staging: { parts: [{ at: CONTROLS, as: 'card' }], nudge: [2, 4] },
      open: async page => {
        await openControls(page);
        await holdBack(page, 'control', 'POST', /\/cameras\/[^/]+\/control$/u, allowed);
      },
      play: async stage => {
        await stage.hold(0.6);
        await stage.click('aside button:has-text("Kestrel close-up")', { across: 0.6, down: 0.6, seconds: 0.8 });
        await stage.hold(0.5);
        await letGo(stage.page, 'control');
        await stage.hold(2.2);
      }
    }
  }
};
