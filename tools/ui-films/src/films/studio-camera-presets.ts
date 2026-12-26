import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import type { Point, Stage } from '../stage.ts';
import { holdBack, letGo } from '../answers.ts';
import {
  allowed,
  CAMERAS,
  DECK,
  deckPart,
  onlyOnDeck,
  openKept,
  presetOf,
  PRESETS,
  type DeckPart,
  type Preset
} from '../cameras.ts';
import { answer } from '../studio-world.ts';
import { ALERT, DIALOG, dialogsOver, mark, marked, MENU, OPENED, PANE } from '../studio-parts.ts';

// A camera's saved positions, on its page, and the full-screen view it is operated from, with every other beside it.

const TILES = deckPart('presets');
const press = { across: 0.75, down: 0.7 };
const go = (name: string) => `[aria-label="Go to ${name}"]`;
const manage = (name: string) => `[aria-label="Manage ${name}"]`;
const item = (name: string) => `${MENU} [role="menuitem"]:has-text("${name}")`;

const openPresets = (presets: Preset[]) => async (page: Page) => {
  await openKept(page, `/cameras/${CAMERAS.badger}`, go(presets[0].name), { presets: { [CAMERAS.badger]: presets } });
};

type Playing = Pick<Film, 'covers' | 'play'>;

/** A film of a few parts of the deck, and what opens over them. */
const partsOf = (uses: DeckPart[], width: number, film: Playing & Partial<Film>, presets: Preset[]): Film => ({
  app: 'studio',
  viewport: { width: 980, height: 960 },
  start: [470, 330],
  staging: { parts: [...uses.map(name => ({ at: deckPart(name) })), ...OPENED], nudge: [3, 5] },
  open: async page => {
    await openPresets(presets)(page);
    await onlyOnDeck(page, uses, width);
  },
  ...film
});

/** A film of the presets alone. */
const tiles = (film: Playing, presets = PRESETS, width = 360, uses: DeckPart[] = ['presets']) =>
  partsOf(uses, width, { start: [440, 345], ...film }, presets);

/** A film of the presets with the camera's picture over them. */
const withPicture = (film: Playing) => partsOf(['picture', 'presets'], 480, film, PRESETS);

/** Where the pointer rests, clear of the presets. */
const ASIDE: Point = [640, 400];

/** The same, where a dialog opens. */
const asked = (film: Playing, presets = PRESETS, uses: DeckPart[] = ['presets'], start: Point = ASIDE): Film => {
  const made = partsOf(uses, 360, { viewport: { width: 980, height: 700 }, start, ...film }, presets);
  return {
    ...made,
    open: async page => {
      await made.open(page);
      await page.addStyleTag({ content: `${DECK} { margin-inline: auto }` });
      await page.waitForTimeout(200);
      await dialogsOver(page, TILES);
    }
  };
};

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

/** What of the controls is another camera's once it is swapped to. */
const SWAPPED: DeckPart[] = ['zoom', 'stick', 'presets'];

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
    'preset-go': withPicture({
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
        await stage.move([480, 350], 0.6);
        await stage.hold(0.6);
      }
    }),
    'preset-save': asked(
      {
        covers: ['preset-save'],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(`${deckPart('save')} button:has-text("Save position")`, press);
          await stage.look(DIALOG, -0.3);
          await stage.hold(0.9);
          await stage.type('home');
          await stage.hold(0.4);
          await send(stage, `${DIALOG} button:has-text("Save preset")`);
          await stage.look(TILES);
          // The preset first, and then what the camera sees from it.
          await stage.hold(1.1);
          await answer(stage.page);
          await stage.hold(1.5);
        }
      },
      PRESETS.slice(1),
      ['save', 'presets'],
      [680, 182]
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
    'preset-overwrite': asked({
      covers: ['preset-overwrite', 'ui-alert-dialog'],
      play: async stage => {
        await stage.hold(0.4);
        await openMenu(stage, 'pond');
        await stage.click(item('Set to current position'), { ...press, seconds: 0.4 });
        await stage.look(ALERT, -0.3);
        await stage.hold(1.2);
        await send(stage, `${ALERT} button:has-text("Replace")`);
        await stage.look(TILES);
        // Off the presets, for none to say its name.
        await stage.move(ASIDE, 0.5);
        await stage.hold(0.4);
        await answer(stage.page);
        await stage.hold(1.5);
      }
    }),
    'preset-rename': asked({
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
        await stage.look(TILES);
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
        await stage.move([480, 350], 0.7);
        await stage.hold(1);
      }
    }),
    'preset-delete': asked({
      covers: ['preset-delete'],
      play: async stage => {
        await stage.hold(0.4);
        await openMenu(stage, 'pond');
        await stage.click(item('Delete'), { ...press, seconds: 0.5 });
        await stage.look(ALERT, -0.3);
        await stage.hold(1.1);
        await send(stage, `${ALERT} button:has-text("Delete")`);
        await stage.look(TILES);
        await stage.move(ASIDE, 0.5);
        await stage.hold(1.3);
      }
    }),
    'preset-scroll': tiles(
      {
        covers: ['preset-scroll', 'ui-scroll-area'],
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
      ],
      500,
      ['presets', 'scrollbar']
    ),
    'controls-open': {
      app: 'studio',
      covers: ['camera-open-controls', 'controls-open'],
      viewport: { width: 1024, height: 560 },
      start: [820, 150],
      staging: {
        parts: [{ at: marked('button') }, { at: CONTROLS, as: 'card' }],
        nudge: [2, 4]
      },
      open: async page => {
        await openPresets(PRESETS)(page);
        await mark(page, `${PANE} a:has-text("Controls") >> nth=-1`, 'button');
      },
      play: async stage => {
        await stage.look(marked('button'));
        await stage.hold(0.6);
        await stage.click(marked('button'), press);
        await stage.hold(0.35);
        await stage.look(CONTROLS, -0.3);
        await stage.hold(2.3);
      }
    },
    'controls-swap': {
      app: 'studio',
      covers: ['controls-swap'],
      viewport: { width: 1024, height: 520 },
      start: [640, 200],
      staging: {
        parts: [
          { at: `${CONTROLS} .relative:has(> p):has(> [role="application"], > div canvas)` },
          ...SWAPPED.map(name => ({ at: deckPart(name) })),
          { at: `${CONTROLS} li:nth-child(-n + 3)` }
        ],
        nudge: [2, 4]
      },
      open: async page => {
        await openControls(page);
        await page.addStyleTag({
          content: `${CONTROLS} > header, ${CONTROLS} aside h2, ${CONTROLS} li:nth-child(n + 4), ${deckPart('bar')},
            ${deckPart('modes')}, ${deckPart('hint')} { display: none !important } ${CONTROLS} { padding-top: 16px }`
        });
        await page.waitForTimeout(400);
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
