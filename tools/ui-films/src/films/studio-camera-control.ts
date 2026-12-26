import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import type { Point, Stage, Staging } from '../stage.ts';
import { answer } from '../answers.ts';
import { openStudio } from '../studio.ts';
import {
  allowControl,
  CAMERAS,
  DECK,
  deckPart,
  FIXED,
  heard,
  onlyOnDeck,
  openCamera,
  PICTURE_LAYER,
  PRESETS,
  setCamera,
  withCameras,
  type DeckPart
} from '../cameras.ts';
import { choose } from '../studio-parts.ts';

// Moving a camera from its page: on its picture, with the joystick and the slider, by the keys and with a gamepad.
// The camera is the film's own (../cameras.ts), and turns as it is told.

const NAME = 'Badger overhead';
/** The browser of another of the world's members, as the agent names it while they hold the camera. */
const OTHER = 'cb05323465294e729787f6a8cfce32f3e8cd681115b54ac9fe231da2b2fe09cd';
const TOOLTIP = '[data-slot="tooltip-content"]';
const PAD = '[aria-label^="Joystick"]';
const mode = (name: string) => `[aria-label="What a press on the picture does"] [aria-label="${name}"]`;

const viewport = { width: 980, height: 960 };

const openBadger = (page: Page) => openCamera(page, CAMERAS.badger, { presets: { [CAMERAS.badger]: PRESETS } });

/** The badgers' camera with a press on its picture already meaning something. */
const openIn = (name: string) => async (page: Page) => {
  await openBadger(page);
  await page.locator(mode(name)).click();
  await page.mouse.move(5, 5);
  await page.waitForTimeout(400);
};

/** Its page with the Camera tab open. */
const openSettings = async (page: Page) => {
  await openBadger(page);
  await page.locator(tab('Camera')).click();
  await page.waitForTimeout(400);
};

const tab = (name: string) => `${DECK} [role="tab"]:has-text("${name}")`;

interface Moving extends Pick<Film, 'covers' | 'open' | 'play'> {
  start?: Point;
  /** What of the deck it shows: the picture, unless it says otherwise. */
  uses?: DeckPart[];
  width?: number;
  staging?: Partial<Staging>;
}

/** Most of the films here: the picture and what it is moved by, or whatever else is used, and nothing around them. */
const onDeck = ({ uses = [], width, staging, open, ...film }: Moving): Film => ({
  app: 'studio',
  viewport,
  start: [500, 330],
  staging: { parts: [...uses.map(name => ({ at: deckPart(name) })), { at: TOOLTIP }], ...staging },
  open: async page => {
    await open(page);
    await onlyOnDeck(page, uses, width);
  },
  ...film
});

/** Someone else takes the camera and pans it. */
async function takenOver(stage: Stage) {
  const holder = { peer: OTHER, expiresAt: '2026-06-01T10:31:00.000Z' };
  await setCamera(stage.page, NAME, { holder, drive: { pan: 0.35, tilt: 0.05, zoom: 0, focus: 0 } });
  await heard(stage.page);
}

/**
 * Takes the focus off a button that was held. Left on it, the next button's press would move the focus as it begins,
 * and the first, losing it, lets go of the camera: the second then drives nothing.
 */
const unfocus = (page: Page) =>
  page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });

const REST = { pan: 0, tilt: 0, zoom: 0, focus: 0 };

/** Stands for a gamepad, which the page reads as it would a real one. */
function plugIn() {
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 }));
  const pad = {
    id: 'Film gamepad',
    index: 0,
    connected: true,
    mapping: 'standard',
    timestamp: 0,
    axes: [0, 0, 0, 0],
    buttons
  };
  globalThis.filmPad = pad;
  globalThis.filmPadSeen = false;
  // As a browser does, it is there only once one of its buttons is pressed.
  const seen = () => (globalThis.filmPadSeen ? [pad] : []);
  Object.assign(navigator, { getGamepads: seen });
}

interface Pad {
  axes: number[];
  buttons: PadButton[];
}

interface PadButton {
  pressed: boolean;
  value: number;
}

declare global {
  /** The gamepad, and whether the browser has seen it. */
  var filmPad: Pad;
  var filmPadSeen: boolean;
}

const pressPad = (page: Page) =>
  page.evaluate(() => {
    globalThis.filmPadSeen = true;
    globalThis.dispatchEvent(new Event('gamepadconnected'));
  });

/** Moves the gamepad's left stick, and its right trigger, from where they are, over some seconds. */
async function lean(stage: Stage, [x, y, trigger]: readonly [number, number, number], seconds: number) {
  const count = Math.round(seconds * 60);
  const from = await stage.page.evaluate(() => {
    const { filmPad } = globalThis;
    return [filmPad.axes[0], filmPad.axes[1], filmPad.buttons[7].value];
  });
  for (let i = 1; i <= count; i++) {
    const p = i / count;
    const to = [x, y, trigger].map((value, k) => from[k] + (value - from[k]) * p * p * (3 - 2 * p));
    await stage.page.evaluate(([left, up, pull]) => {
      const { filmPad } = globalThis;
      filmPad.axes[0] = left;
      filmPad.axes[1] = up;
      Object.assign(filmPad.buttons[7], { value: pull, pressed: pull > 0.1 });
    }, to);
    await stage.hold(1 / 60);
  }
}

const openWithPad = async (page: Page) => {
  await page.addInitScript(plugIn);
  await openBadger(page);
  // The pad is read only by a page that has the focus.
  await page.evaluate(() => {
    document.hasFocus = () => true;
  });
};

export const area: Area = {
  films: {
    'camera-steer': onDeck({
      covers: ['camera-steer-drag'],
      uses: ['picture', 'hint', 'stick'],
      open: openBadger,
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(PICTURE_LAYER, 0.42, 0.55), 0.6);
        await stage.hold(0.1);
        await stage.grab();
        await stage.hold(0.15);
        await stage.move(await stage.at(PICTURE_LAYER, 0.58, 0.45), 0.9);
        await stage.hold(0.8);
        await stage.move(await stage.at(PICTURE_LAYER, 0.33, 0.6), 0.9);
        await stage.hold(0.7);
        await stage.up();
        await stage.hold(1);
      }
    }),
    'camera-point': onDeck({
      covers: ['camera-point-click'],
      uses: ['picture', 'hint'],
      open: openIn('Point'),
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(PICTURE_LAYER, 0.63, 0.5), 0.7);
        await stage.hold(0.25);
        await stage.press();
        await stage.hold(1.6);
        await stage.move(await stage.at(PICTURE_LAYER, 0.27, 0.42), 0.7);
        await stage.hold(0.2);
        await stage.press();
        await stage.hold(2);
      }
    }),
    'camera-box': onDeck({
      covers: ['camera-box-zoom'],
      uses: ['picture', 'hint'],
      open: openIn('Box'),
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(PICTURE_LAYER, 0.5, 0.22), 0.7);
        await stage.hold(0.2);
        await stage.down();
        await stage.hold(0.1);
        await stage.move(await stage.at(PICTURE_LAYER, 0.87, 0.67), 1);
        await stage.hold(0.35);
        await stage.up();
        await stage.hold(2.2);
      }
    }),
    'camera-surface-modes': onDeck({
      covers: ['camera-surface-mode'],
      uses: ['picture', 'modes', 'hint'],
      open: openBadger,
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(mode('Point')), 0.7);
        await stage.hold(0.6);
        await stage.move(await stage.at(mode('Box')), 0.35);
        await stage.hold(0.7);
        await stage.press();
        await stage.hold(0.5);
        await stage.move(await stage.at(PICTURE_LAYER, 0.5, 0.75), 0.9);
        await stage.hold(1.2);
      }
    }),
    'camera-keys': onDeck({
      covers: ['camera-keys'],
      uses: ['picture', 'hint', 'stick'],
      staging: { noPointer: true },
      open: async page => {
        await openBadger(page);
        // What is before the picture has the focus, for Tab to go on from.
        await page.locator('a:has-text("Controls"), button:has(svg)').last().focus();
        await page.locator(PICTURE_LAYER).evaluate(element => {
          const before = document.createElement('button');
          before.dataset.filmSkip = '';
          before.style.cssText = 'position:absolute;width:1px;height:1px;opacity:0';
          element.before(before);
          before.focus();
        });
      },
      play: async stage => {
        const { keyboard } = stage.page;
        // Pressed and held for as long as a finger rests on it.
        const held = async (key: string, seconds: number) => {
          await keyboard.down(key);
          await stage.hold(seconds);
          await keyboard.up(key);
          await stage.hold(0.45);
        };
        await stage.hold(0.6);
        await keyboard.press('Tab');
        await stage.hold(0.8);
        await held('ArrowRight', 1.1);
        await held('ArrowUp', 0.6);
        await held('+', 0.9);
        await held('ArrowLeft', 0.9);
        await stage.hold(0.6);
      }
    }),
    'camera-joystick': onDeck({
      covers: ['camera-joystick'],
      uses: ['picture', 'stick'],
      open: openBadger,
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(PAD), 0.7);
        await stage.hold(0.15);
        await stage.grab();
        await stage.hold(0.1);
        await stage.move(await stage.at(PAD, 0.82, 0.4), 0.7);
        await stage.hold(0.9);
        await stage.move(await stage.at(PAD, 0.2, 0.3), 0.8);
        await stage.hold(0.8);
        await stage.up();
        await stage.hold(1);
      }
    }),
    'camera-nudge': onDeck({
      covers: ['camera-nudge'],
      uses: ['picture', 'stick'],
      open: openBadger,
      play: async stage => {
        const nudge = (way: string) => `[aria-label="Move ${way} while held"]`;
        await stage.hold(0.3);
        await stage.move(await stage.at(nudge('right')), 0.7);
        await stage.hold(0.2);
        await stage.down();
        await stage.hold(1.1);
        await stage.up();
        await stage.hold(0.35);
        await unfocus(stage.page);
        await stage.move(await stage.at(nudge('up')), 0.5);
        await stage.hold(0.15);
        await stage.down();
        await stage.hold(0.9);
        await stage.up();
        await stage.hold(1);
      }
    }),
    'camera-zoom': onDeck({
      covers: ['camera-zoom-slider'],
      uses: ['picture', 'zoom'],
      open: openBadger,
      play: async stage => {
        const slider = '[aria-label="Zoom"]';
        await stage.hold(0.3);
        await stage.move(await stage.at(slider, 0.5, 0.815), 0.7);
        await stage.hold(0.15);
        await stage.grab();
        await stage.hold(0.1);
        await stage.move(await stage.at(slider, 0.5, 0.25), 1.4);
        await stage.hold(0.3);
        await stage.up();
        await stage.hold(0.6);
        await stage.move(await stage.at('[aria-label="Zoom out while held"]'), 0.6);
        await stage.hold(0.15);
        await stage.down();
        await stage.hold(1.2);
        await stage.up();
        await stage.hold(1);
      }
    }),
    'camera-gamepad': onDeck({
      covers: ['camera-gamepad'],
      uses: ['picture', 'zoom', 'stick', 'gamepad'],
      staging: { noPointer: true },
      open: openWithPad,
      play: async stage => {
        await stage.hold(0.6);
        await pressPad(stage.page);
        await stage.hold(0.8);
        await lean(stage, [0.85, -0.25, 0], 0.4);
        await stage.hold(0.9);
        await lean(stage, [0, 0, 0], 0.2);
        await stage.hold(0.3);
        await lean(stage, [0, 0, 0.8], 0.3);
        await stage.hold(0.8);
        await lean(stage, [0, 0, 0], 0.2);
        await lean(stage, [-0.7, 0.2, 0], 0.4);
        await stage.hold(0.6);
        await lean(stage, [0, 0, 0], 0.2);
        await stage.hold(0.9);
      }
    }),
    'camera-gamepad-switch': {
      covers: ['camera-gamepad-switch'],
      app: 'studio',
      viewport,
      start: [560, 990],
      staging: { parts: [{ at: deckPart('stick') }, { at: TOOLTIP }], nudge: [3, 6] },
      open: async page => {
        await openWithPad(page);
        await pressPad(page);
        await page.waitForTimeout(300);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at('[aria-label="Switch the gamepad off"]', 0.35), 0.6);
        await stage.hold(1.2);
        await stage.press();
        await stage.hold(1.4);
        await stage.move([560, 1000], 0.6);
        await stage.hold(0.8);
      }
    },
    'camera-locked': onDeck({
      covers: ['camera-locked'],
      uses: ['picture', 'zoom', 'stick', 'notice'],
      width: 400,
      staging: { noPointer: true },
      open: openBadger,
      play: async stage => {
        await stage.hold(0.8);
        await takenOver(stage);
        await stage.hold(2.2);
        await setCamera(stage.page, NAME, { drive: REST });
        await stage.hold(1);
        await setCamera(stage.page, NAME, { holder: null });
        await heard(stage.page);
        await stage.hold(1.2);
      }
    }),
    'camera-take-control': onDeck({
      covers: ['camera-take-control'],
      uses: ['picture', 'zoom', 'stick', 'notice'],
      width: 400,
      open: async page => {
        await openBadger(page);
        const holder = { peer: OTHER, expiresAt: '2026-06-01T10:31:00.000Z' };
        await setCamera(page, NAME, { holder });
        await page.locator('button:has-text("Take control")').first().waitFor();
        await page.waitForTimeout(400);
      },
      play: async stage => {
        await stage.hold(0.6);
        await stage.click('button:has-text("Take control") >> nth=0', { across: 0.7, down: 0.7 });
        await stage.hold(0.7);
        await stage.move(await stage.at(PICTURE_LAYER, 0.45, 0.6), 0.6);
        await stage.hold(0.1);
        await stage.grab();
        await stage.move(await stage.at(PICTURE_LAYER, 0.6, 0.55), 0.7);
        await stage.hold(0.8);
        await stage.up();
        await stage.hold(1);
      }
    }),
    'camera-refused': onDeck({
      covers: ['camera-refusals'],
      uses: ['picture', 'notice', 'stick', 'zoom'],
      staging: { noPointer: true },
      open: async page => {
        await withCameras(page, { presets: { [CAMERAS.badger]: PRESETS } });
        const refused = { error: 'unavailable', error_description: 'No active agent' };
        await answer(page, 'POST', /\/cameras\/[^/]+\/control$/u, () => refused, 503);
        await openStudio(page, `/cameras/${CAMERAS.badger}`, 'text=controlled right now');
      },
      play: async stage => {
        const { page } = stage;
        await stage.hold(1.8);
        // It is asked for again every twenty seconds: the film goes on from just before the next.
        await allowControl(page);
        await page.clock.runFor(18_000);
        await stage.hold(2);
      }
    }),
    'camera-command-failed': onDeck({
      covers: ['camera-command-failed'],
      uses: ['picture', 'hint'],
      open: async page => {
        await openBadger(page);
        await setCamera(page, NAME, { refuses: 'camera_failed' });
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(PICTURE_LAYER, 0.42, 0.55), 0.6);
        await stage.grab();
        await stage.move(await stage.at(PICTURE_LAYER, 0.58, 0.5), 0.7);
        await stage.hold(1);
        await stage.up();
        await stage.hold(0.8);
        await setCamera(stage.page, NAME, { refuses: undefined });
        await stage.grab();
        await stage.move(await stage.at(PICTURE_LAYER, 0.42, 0.55), 0.7);
        await stage.hold(0.8);
        await stage.up();
        await stage.hold(0.9);
      }
    }),
    'camera-deck-tabs': onDeck({
      covers: ['camera-deck-tabs'],
      uses: ['bar', 'stick', 'zoom', 'gamepad', 'presets', 'options', 'actions', 'focus', 'position', 'focused'],
      start: [420, 185],
      open: openBadger,
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(tab('Camera'), { down: 0.7 });
        await stage.hold(1.4);
        await stage.click(tab('Controls'), { down: 0.7 });
        await stage.hold(1.2);
      }
    }),
    'camera-actions': onDeck({
      covers: ['camera-actions'],
      uses: ['actions'],
      start: [420, 260],
      open: openSettings,
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('button:has-text("Run the wiper")', { across: 0.85, down: 0.75 });
        await stage.hold(1.8);
        await stage.click('button:has-text("Stop")', { across: 0.8, down: 0.75 });
        await stage.hold(1.2);
      }
    }),
    'camera-options': onDeck({
      covers: ['camera-options'],
      uses: ['picture', 'options'],
      open: openSettings,
      play: async stage => {
        await stage.hold(0.4);
        await choose(stage, `:nth-match(${DECK} select, 2)`, 'off', 0.7);
        await stage.hold(0.12);
        // Without the filter it sees as at night, in grey.
        await setCamera(stage.page, NAME, { night: true });
        await stage.hold(1.8);
      }
    }),
    'camera-focus': onDeck({
      covers: ['camera-focus-hold'],
      uses: ['picture', 'focus', 'focused'],
      open: openSettings,
      play: async stage => {
        const button = (way: string) => `[aria-label="Focus ${way} while held"]`;
        await stage.hold(0.4);
        await stage.move(await stage.at(button('nearer')), 0.6);
        await stage.hold(0.15);
        await stage.down();
        await stage.hold(1.4);
        await stage.up();
        await stage.hold(0.5);
        await unfocus(stage.page);
        await stage.move(await stage.at(button('further')), 0.4);
        await stage.hold(0.15);
        await stage.down();
        await stage.hold(1.4);
        await stage.up();
        await stage.hold(1);
      }
    }),
    'camera-position': onDeck({
      covers: ['camera-position-live'],
      uses: ['picture', 'position', 'focused'],
      open: openSettings,
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at(PICTURE_LAYER, 0.4, 0.5), 0.6);
        await stage.grab();
        await stage.move(await stage.at(PICTURE_LAYER, 0.6, 0.35), 0.9);
        await stage.hold(1.2);
        await stage.up();
        await stage.hold(1.4);
      }
    }),
    'camera-uncontrollable': onDeck({
      covers: ['camera-uncontrollable'],
      uses: ['bar', 'notice'],
      start: [420, 185],
      open: async page => {
        await openCamera(page, CAMERAS.feeding, { capabilities: { 'Feeding station close-up': FIXED } }, tab('Camera'));
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(tab('Camera'), { down: 0.7 });
        await stage.hold(1.8);
      }
    })
  }
};
