import type { Area, Film } from '../film.ts';
import { FOX, IN_SCAN, openSimulator, PLACED, scanLoaded, session, type World } from '../simulator.ts';
import type { Point, Stage, Staging } from '../stage.ts';

// The simulator's scans: bringing one in, flying through it, and making cameras in it.

const PLAN = 'aside svg.cursor-crosshair';
const OPTIONS = 'aside [data-slot="collapsible"]';
const PANEL = 'aside > div:first-child';
const LOW = { across: 0.85, down: 0.78 };
const SCAN = { dir: '/scans/holt', name: 'Otter holt', cameras: 0 };

/** Under the picture, clear of everything there. */
const CLEAR: Point = [700, 722];

const settle = ({ page }: Stage) => page.waitForTimeout(150);
/** A scan being opened, until it can be seen: the app has its file a quarter of a second on, and its measure at 0.9 s. */
const opening = async (stage: Stage) => {
  await stage.hold(0.6);
  await scanLoaded(stage.page);
  await stage.hold(0.4);
};

interface Scan extends Pick<Film, 'covers' | 'play'> {
  /** Whether it begins in the scan editor, rather than on the list. */
  editing?: boolean;
  unfolded?: boolean;
  /** A window tall enough for all of the options. */
  tall?: boolean;
  world?: World;
  start?: Film['start'];
  staging?: Partial<Staging>;
}

// Each opens on the list; those in the editor go on to it, wait for the scan, and unfold its options if they are shown.
const film = ({
  covers,
  play,
  editing,
  unfolded,
  tall = unfolded,
  world = {},
  start = [700, 722],
  staging
}: Scan): Film => ({
  covers,
  app: 'simulator',
  viewport: { width: 1100, height: tall ? 860 : 760 },
  start,
  staging: { parts: [{ at: 'body', as: 'page' }], nudge: [3, 8], ...staging },
  // It opens on the list, goes on to the editor for the films set there, and unfolds the options for those that show them.
  open: async page => {
    await openSimulator(page, { cameras: [FOX], scans: [SCAN], session: session(), ...world });
    if (editing) {
      await page.locator('button:has-text("a camera…")').click();
      await page.locator('text=above the floor').waitFor();
      await scanLoaded(page);
      await page.locator('text=Opening the scan…').waitFor({ state: 'hidden' });
    }
    if (tall) await page.locator(OPTIONS).locator('button').first().click();
    if (tall && !unfolded) {
      // Folded again, but with the room it takes, as the sheet behind is as large as the film begins.
      await page.locator(OPTIONS).evaluate((options: HTMLElement) => {
        options.style.minHeight = `${options.offsetHeight}px`;
      });
      await page.locator(OPTIONS).locator('button').first().click();
    }
    await page.waitForTimeout(editing ? 800 : 300);
  },
  play
});

const WITH_CAMERA: World = {
  cameras: [FOX, IN_SCAN],
  scans: [{ ...SCAN, cameras: 1 }],
  session: session([PLACED])
};

/** What a new camera is to be: its name and options. */
const NEW: Partial<Staging> = { parts: [{ at: 'aside hr ~ *' }], sheet: 24, closest: 3, nudge: [1, 3] };

/** What is set for a camera, and the picture it changes. */
const SETTING: Partial<Staging> = {
  parts: [{ at: 'main div.bg-black' }, { at: OPTIONS }],
  sheet: 24,
  nudge: [1, 3]
};
const option = (group: string, name: string) => `aside [aria-label="${group}"] >> text="${name}"`;

/** Holds a key down for a while. */
async function fly(stage: Stage, key: string, seconds: number) {
  await stage.page.keyboard.down(key);
  await stage.hold(seconds);
  await stage.page.keyboard.up(key);
}

export const area: Area = {
  films: {
    'scan-import': film({
      covers: ['sim-import-scan', 'sim-scan-loading'],
      world: { scans: [], picks: ['/scans/otter-holt.ply'] },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('header button:has-text("Import scan")', LOW);
        // The system's own picker opens over the window here.
        await opening(stage);
        await stage.move(CLEAR, 0.7);
        await stage.hold(1.6);
      }
    }),
    'scan-open': film({
      covers: ['sim-scan-open'],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('button:has-text("Place a camera…")', LOW);
        await opening(stage);
        await stage.move(CLEAR, 0.7);
        await stage.hold(1.6);
      }
    }),
    'scan-delete': film({
      covers: ['sim-scan-delete'],
      world: WITH_CAMERA,
      start: [820, 400],
      staging: { parts: [{ at: 'main section:not(.bg-card)' }], sheet: 18 },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Delete scan"]', { across: 0.65, down: 0.7 });
        await stage.hold(1);
        await stage.click('button:text-is("Delete")', { ...LOW, seconds: 0.4 });
        await stage.hold(0.1);
        await settle(stage);
        await stage.hold(1.5);
      }
    }),
    'scan-look': film({
      covers: ['sim-scan-look'],
      editing: true,
      play: async stage => {
        await stage.hold(0.4);
        await stage.move([520, 380], 0.6);
        await stage.hold(0.15);
        await stage.grab();
        await stage.hold(0.12);
        await stage.move([250, 350], 1.4);
        await stage.move([420, 430], 1);
        await stage.hold(0.2);
        await stage.up();
        await stage.hold(1);
      }
    }),
    'scan-fly': film({
      covers: ['sim-scan-fly'],
      editing: true,
      staging: { noPointer: true },
      play: async stage => {
        await stage.hold(0.5);
        await fly(stage, 'KeyW', 1);
        await stage.hold(0.2);
        await fly(stage, 'ArrowRight', 0.6);
        await stage.hold(0.2);
        await fly(stage, 'KeyA', 0.8);
        await stage.hold(0.2);
        await fly(stage, 'KeyE', 0.3);
        await stage.hold(1);
      }
    }),
    'scan-wheel': film({
      covers: ['sim-scan-wheel'],
      editing: true,
      play: async stage => {
        await stage.hold(0.3);
        await stage.move([400, 360], 0.6);
        await stage.hold(0.2);
        await stage.scroll(-170, 1.5);
        await stage.hold(0.4);
        await stage.scroll(120, 1.2);
        await stage.hold(1);
      }
    }),
    'scan-step': film({
      covers: ['sim-scan-step'],
      editing: true,
      play: async stage => {
        const step = (help: string) => `[aria-label^="${help}"]`;
        await stage.hold(0.4);
        for (const [help, times] of [
          ['Step forward', 3],
          ['Turn right', 2],
          ['Rise', 2],
          ['Tilt down', 1]
        ] as const) {
          await stage.move(await stage.at(step(help), 0.65, 0.7), 0.45);
          for (let i = 0; i < times; i++) {
            await stage.hold(0.12);
            await stage.press();
            await stage.hold(0.2);
          }
        }
        await stage.hold(1);
      }
    }),
    'scan-plan': film({
      covers: ['sim-scan-plan'],
      editing: true,
      world: WITH_CAMERA,
      // On the plan the marker goes just where the pointer is, which would hide it.
      staging: { nudge: [11, 11] },
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at(PLAN, 0.62, 0.72), 0.7);
        await stage.hold(0.2);
        await stage.press();
        await stage.hold(0.8);
        await stage.move(await stage.at(PLAN, 0.36, 0.7), 0.5);
        await stage.down();
        await stage.hold(0.1);
        await stage.move(await stage.at(PLAN, 0.52, 0.55), 1.3);
        await stage.up();
        await stage.hold(1);
      }
    }),
    'scan-name': film({
      covers: ['sim-scan-name'],
      editing: true,
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Scan name"]', { across: 0.6, down: 0.7 });
        await stage.page.locator('[aria-label="Scan name"]').selectText();
        await stage.hold(0.3);
        await stage.type('Riverbank holt');
        await stage.hold(0.1);
        await settle(stage);
        await stage.hold(1.4);
      }
    }),
    'scan-camera-name': film({
      covers: ['sim-camera-name'],
      editing: true,
      start: [1050, 590],
      staging: NEW,
      play: async stage => {
        const name = 'aside label:has-text("Name") input, aside div:has(> span:text-is("Name")) input';
        await stage.hold(0.4);
        await stage.click(name, { across: 0.75, down: 0.7 });
        await stage.page.locator(name).first().selectText();
        await stage.hold(0.3);
        await stage.type('Pond, from the gate');
        await stage.hold(1.3);
      }
    }),
    'scan-options': film({
      covers: ['sim-making-options'],
      editing: true,
      tall: true,
      start: [1050, 700],
      staging: NEW,
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('aside [data-slot="collapsible-trigger"]', { across: 0.2, down: 0.75 });
        await stage.hold(1.8);
      }
    }),
    'scan-surroundings': film({
      covers: ['sim-surroundings'],
      editing: true,
      unfolded: true,
      start: [1060, 690],
      staging: SETTING,
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(option('Around the scan', 'Indoors'), LOW);
        await stage.hold(1.4);
        await stage.click(option('Around the scan', 'Outdoors'), { ...LOW, seconds: 0.4 });
        await stage.hold(1.2);
      }
    }),
    'scan-cleanup': film({
      covers: ['sim-cleanup'],
      editing: true,
      unfolded: true,
      start: [1060, 690],
      staging: SETTING,
      play: async stage => {
        await stage.hold(0.6);
        await stage.click(option('Clean-up', 'Light'), LOW);
        await stage.hold(1.3);
        await stage.click(option('Clean-up', 'Strong'), { ...LOW, seconds: 0.4 });
        await stage.hold(1.5);
      }
    }),
    'scan-detail': film({
      covers: ['sim-detail'],
      editing: true,
      unfolded: true,
      start: [1060, 700],
      staging: NEW,
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(option('Detail', 'Fine'), LOW);
        await stage.hold(1);
        await stage.click(option('Detail', 'Quick'), { ...LOW, seconds: 0.4 });
        await stage.hold(1.2);
      }
    }),
    'scan-up': film({
      covers: ['sim-scan-up'],
      editing: true,
      unfolded: true,
      start: [1060, 690],
      staging: SETTING,
      play: async stage => {
        const turn = async (name: string) => {
          await stage.click(option('Which way is up', name), { ...LOW, seconds: 0.5 });
          await opening(stage);
          await stage.hold(1.2);
        };
        await stage.hold(0.4);
        await turn('Y up');
        await turn('Auto');
      }
    }),
    'scan-make': film({
      covers: ['sim-make-camera'],
      editing: true,
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('button:has-text("Create camera here")', LOW);
        await stage.hold(2);
        await settle(stage);
        await stage.hold(1.6);
      }
    }),
    'scan-move': film({
      covers: ['sim-move-camera'],
      editing: true,
      world: WITH_CAMERA,
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('aside button:has-text("Move…")', LOW);
        await stage.hold(0.4);
        await stage.move(CLEAR, 0.6);
        await fly(stage, 'KeyA', 0.8);
        await stage.hold(0.2);
        await stage.click('button:has-text("Move the camera here")', LOW);
        await stage.hold(2);
        await settle(stage);
        await stage.hold(1.4);
      }
    }),
    'scan-move-from-card': film({
      covers: ['sim-move-from-card'],
      world: { ...WITH_CAMERA, cameras: [IN_SCAN, FOX] },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('section.bg-card button:has-text("Move…")', LOW);
        await opening(stage);
        await stage.move(CLEAR, 0.7);
        await stage.hold(1.6);
      }
    }),
    'scan-remove-camera': film({
      covers: ['sim-remove-scan-camera'],
      editing: true,
      world: WITH_CAMERA,
      start: [1060, 610],
      staging: { parts: [{ at: PANEL }], sheet: 18 },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('aside button:has-text("Move…")', LOW);
        await stage.hold(0.9);
        await stage.click('aside [aria-label="Remove"]', { across: 0.65, down: 0.7, seconds: 0.4 });
        await stage.hold(0.1);
        await settle(stage);
        await stage.hold(1.5);
      }
    }),
    'scan-back': film({
      covers: ['sim-scan-back'],
      editing: true,
      world: WITH_CAMERA,
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('button:text-is("Cameras")', LOW);
        await stage.hold(0.2);
        await settle(stage);
        await stage.hold(0.3);
        await stage.move(CLEAR, 0.8);
        await stage.hold(1.2);
      }
    })
  }
};
