import type { Area, Film } from '../film.ts';
import { FOX, IN_SCAN, openSimulator, PLACED, scanLoaded, session, type World } from '../simulator.ts';
import type { Point, Stage, Staging } from '../stage.ts';

// The simulator's scans: bringing one in, flying through it, and making cameras in it.

const VIEW = 'main div.bg-black';
const PLAN = 'aside div.aspect-square';
const OPTIONS = 'aside [data-slot="collapsible"]';
const LOW = { across: 0.85, down: 0.78 };
const SCAN = { dir: '/scans/holt', name: 'Otter holt', cameras: 0 };

// What the window holds besides, which each film takes out but for what it is about.
const TITLE = 'main div:has(> [aria-label="Scan name"])';
const BACK = `${TITLE} > button`;
const CONTROLS = 'main div:has(> span + p > kbd)';
const STEPS = `${CONTROLS} > div`;
const KEYS = `${CONTROLS} > p`;
const SCAN_ROW = 'main section:first-child > div.bg-card';
const SCANS = 'main section:has(> div.bg-card)';
const CARD = 'main section.bg-card';
const CAMERAS = `main section:has(> ${CARD.slice(5)})`;
const HEADINGS = 'main section > div:has(> h2)';
const DETAILS = [
  `${CARD} div:has(> [aria-label="Scene light"])`,
  `${CARD} div:has(> div > code):not(:has(h3))`,
  `${CARD} [data-slot="collapsible"]`
];
const FIELD = 'aside div:has(> span + input)';
const PLACED_ROWS = 'aside div:has(> div > [aria-label="Remove"])';
const MAKING = 'aside > div:last-child';
/** The panel's lines of its own: where the view is, and what the panel is for. */
const LINES = ['aside hr', 'aside > div:first-child > p'];
const group = (label: string) => `aside div:has(> [aria-label="${label}"])`;
/** The panel but for one of its options. */
const allBut = (label: string) => [
  PLAN,
  ...LINES,
  FIELD,
  PLACED_ROWS,
  MAKING,
  `${OPTIONS} > button`,
  `${OPTIONS} div:has(> [aria-label]):not(:has(> [aria-label="${label}"]))`
];

/** The panel halfway down, beside the view. */
const MIDDLE = 'aside > div:first-child { justify-content: center }';
/** The view and what is made of it both down at the foot of the window. */
const FOOT = `aside { justify-content: end } aside > div:first-child { flex: none }
  aside > div:last-child { border-color: transparent }
  ${CONTROLS} { justify-content: center }
  main div:has(> div.bg-black) { align-items: end }`;
const TOP = 'main div:has(> div.bg-black) { align-items: start }';

const settle = ({ page }: Stage) => page.waitForTimeout(150);
/** A scan being opened, until it can be seen: the app has its file a quarter of a second on, and its measure at 0.9 s. */
const opening = async (stage: Stage) => {
  await stage.hold(0.6);
  await scanLoaded(stage.page);
  await stage.hold(0.4);
};

interface Scan extends Pick<Film, 'covers' | 'play' | 'start'> {
  /** Whether it begins in the scan editor, rather than on the list. */
  editing?: boolean;
  /** Whether the options are shown as it begins, or folded with the room they take left for them. */
  options?: 'shown' | 'folded';
  world?: World;
  /** The window's size, which the view is as large as fits. */
  size: Point;
  /** Where what is left of the window goes. */
  style?: string;
  staging: Staging;
}

// Each opens on the list, and those in the editor go on to it, wait for the scan, and unfold its options if they are shown.
const film = ({
  covers,
  play,
  editing,
  options,
  world = {},
  start,
  size: [width, height],
  style,
  staging
}: Scan): Film => ({
  covers,
  app: 'simulator',
  viewport: { width, height },
  start,
  staging: { nudge: [2, 5], ...staging },
  // From the list to the editor for those that begin there, then to its options, where they are part of the film.
  open: async page => {
    await openSimulator(page, { cameras: [FOX], scans: [SCAN], session: session(), ...world });
    if (style) await page.addStyleTag({ content: style });
    if (editing) {
      await page.locator('button:has-text("a camera…")').click();
      await page.locator('text=above the floor').waitFor();
      await scanLoaded(page);
      await page.locator('text=Opening the scan…').waitFor({ state: 'hidden' });
    }
    const fold = page.locator(OPTIONS).locator('button').first();
    if (options) await fold.click();
    if (options === 'folded') {
      await page.locator(OPTIONS).evaluate((all: HTMLElement) => {
        all.style.minHeight = `${all.offsetHeight}px`;
      });
      await fold.click();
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
/** Another, by the fence across from it. */
const SECOND: typeof PLACED = {
  ...PLACED,
  id: 101,
  title: 'Otter holt · camera 2',
  pose: { position: [-3.9, -1.4, 1.7], yaw: 48, pitch: -12 }
};

/** The view by itself. */
const VIEW_ONLY: Pick<Scan, 'editing' | 'size' | 'staging'> = {
  editing: true,
  size: [800, 640],
  staging: { parts: [{ at: VIEW, as: 'over' }], without: ['header', TITLE, CONTROLS, 'aside'] }
};

/** One of a camera's options, and the view it changes. */
const setting = (label: string): Pick<Scan, 'editing' | 'options' | 'size' | 'start' | 'style' | 'staging'> => ({
  editing: true,
  options: 'shown',
  size: [732, 430],
  start: [690, 330],
  style: MIDDLE,
  staging: {
    parts: [{ at: VIEW }, { at: group(label) }],
    without: ['header', TITLE, CONTROLS, ...allBut(label)],
    sheet: 20,
    nudge: [1, 3]
  }
});
const option = (label: string, name: string) => `aside [aria-label="${label}"] >> text="${name}"`;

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
      size: [632, 600],
      start: [230, 170],
      style: TOP,
      staging: {
        parts: [{ at: 'header > button:nth-last-child(2)' }, { at: VIEW, as: 'over' }],
        without: [
          'header > div',
          'header > label',
          'header > button:last-child',
          TITLE,
          CONTROLS,
          'aside',
          'main section'
        ]
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('header button:has-text("Import scan")', LOW);
        // The system's own picker opens over the window here.
        await opening(stage);
        await stage.hold(2);
      }
    }),
    'scan-open': film({
      covers: ['sim-scan-open'],
      size: [632, 560],
      start: [380, 130],
      style: TOP,
      staging: {
        parts: [
          { at: SCAN_ROW, as: 'card' },
          { at: VIEW, as: 'over' }
        ],
        without: ['header', HEADINGS, CAMERAS, TITLE, CONTROLS, 'aside']
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('button:has-text("Place a camera…")', LOW);
        await opening(stage);
        await stage.hold(2);
      }
    }),
    'scan-delete': film({
      covers: ['sim-scan-delete'],
      world: WITH_CAMERA,
      size: [600, 300],
      start: [440, 120],
      staging: { parts: [{ at: SCAN_ROW, as: 'card' }], without: ['header', HEADINGS, CAMERAS] },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Delete scan"]', { across: 0.65, down: 0.7 });
        await stage.hold(1);
        await stage.click('button:text-is("Delete")', { ...LOW, seconds: 0.4 });
        await stage.hold(0.1);
        await settle(stage);
        await stage.hold(0.9);
      }
    }),
    'scan-look': film({
      covers: ['sim-scan-look'],
      ...VIEW_ONLY,
      start: [600, 470],
      play: async stage => {
        await stage.hold(0.4);
        await stage.move([540, 330], 0.6);
        await stage.hold(0.15);
        await stage.grab();
        await stage.hold(0.12);
        await stage.move([230, 300], 1.4);
        await stage.move([430, 390], 1);
        await stage.hold(0.2);
        await stage.up();
        await stage.hold(1);
      }
    }),
    'scan-fly': film({
      covers: ['sim-scan-fly'],
      editing: true,
      size: [632, 540],
      start: [600, 500],
      style: FOOT,
      staging: {
        parts: [{ at: VIEW }, { at: KEYS }],
        without: ['header', TITLE, STEPS, `${CONTROLS} > span`, 'aside'],
        sheet: 20,
        noPointer: true
      },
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
      ...VIEW_ONLY,
      start: [600, 470],
      play: async stage => {
        await stage.hold(0.3);
        await stage.move([430, 340], 0.6);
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
      size: [512, 470],
      start: [470, 380],
      style: FOOT,
      staging: {
        parts: [{ at: VIEW }, { at: STEPS }],
        without: ['header', TITLE, KEYS, `${CONTROLS} > span`, 'aside'],
        sheet: 20
      },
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
      size: [808, 480],
      start: [700, 420],
      style: MIDDLE,
      // On the plan the marker goes just where the pointer is, which would hide it.
      staging: {
        parts: [{ at: VIEW }, { at: PLAN }],
        without: ['header', TITLE, CONTROLS, ...LINES, FIELD, OPTIONS, PLACED_ROWS, MAKING],
        sheet: 20,
        nudge: [8, 8]
      },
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
      size: [780, 480],
      start: [420, 320],
      // The two names side by side.
      style: `${MIDDLE} main div:has(> div > [aria-label="Scan name"]) { justify-content: center }
        ${TITLE} { justify-content: end }`,
      staging: {
        parts: [{ at: '[aria-label="Scan name"]' }, { at: FIELD }],
        without: ['header', BACK, 'main div:has(> div.bg-black)', CONTROLS, PLAN, ...LINES, OPTIONS, MAKING],
        sheet: 24
      },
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
      size: [800, 760],
      start: [720, 600],
      staging: { parts: [{ at: FIELD }], sheet: 20, nudge: [1, 3] },
      play: async stage => {
        const name = `${FIELD} > input`;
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
      options: 'folded',
      size: [800, 860],
      start: [720, 560],
      staging: { parts: [{ at: OPTIONS }], sheet: 20, nudge: [1, 3] },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('aside [data-slot="collapsible-trigger"]', { across: 0.2, down: 0.75 });
        await stage.hold(1.8);
      }
    }),
    'scan-surroundings': film({
      covers: ['sim-surroundings'],
      ...setting('Around the scan'),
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
      ...setting('Clean-up'),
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
      options: 'shown',
      size: [800, 860],
      start: [760, 640],
      staging: { parts: [{ at: group('Detail') }], sheet: 20, nudge: [1, 3] },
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
      ...setting('Which way is up'),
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
      size: [732, 430],
      start: [600, 290],
      style: FOOT,
      staging: {
        parts: [{ at: VIEW }, { at: PLACED_ROWS }, { at: MAKING }],
        without: ['header', TITLE, CONTROLS, PLAN, ...LINES, FIELD, OPTIONS],
        sheet: 20
      },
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
      size: [732, 430],
      start: [600, 290],
      style: FOOT,
      staging: {
        parts: [{ at: VIEW }, { at: PLACED_ROWS }, { at: MAKING }],
        without: ['header', TITLE, CONTROLS, PLAN, ...LINES, FIELD, OPTIONS],
        sheet: 20
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('aside button:has-text("Move…")', LOW);
        await stage.hold(0.4);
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
      size: [632, 560],
      start: [400, 180],
      style: TOP,
      staging: {
        parts: [
          { at: CARD, as: 'card' },
          { at: VIEW, as: 'over' }
        ],
        without: ['header', HEADINGS, SCANS, `${CARD} ~ section`, ...DETAILS, TITLE, CONTROLS, 'aside']
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('section.bg-card button:has-text("Move…")', LOW);
        await opening(stage);
        await stage.hold(2);
      }
    }),
    'scan-remove-camera': film({
      covers: ['sim-remove-scan-camera'],
      editing: true,
      world: {
        ...WITH_CAMERA,
        scans: [{ ...SCAN, cameras: 2 }],
        session: session([PLACED, SECOND])
      },
      size: [800, 760],
      start: [700, 520],
      staging: {
        parts: [{ at: PLAN }, { at: PLACED_ROWS }],
        without: [...LINES, FIELD, OPTIONS],
        sheet: 20
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('aside [aria-label="Remove"]', { across: 0.65, down: 0.7, seconds: 0.7 });
        await stage.hold(0.1);
        await settle(stage);
        await stage.hold(1.5);
      }
    }),
    'scan-back': film({
      covers: ['sim-scan-back'],
      editing: true,
      world: WITH_CAMERA,
      size: [632, 560],
      start: [260, 130],
      style: TOP,
      staging: {
        parts: [{ at: BACK }, { at: VIEW, as: 'over' }, { at: CARD, as: 'card' }],
        without: ['header', '[aria-label="Scan name"]', CONTROLS, 'aside', HEADINGS, SCANS, ...DETAILS]
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('button:text-is("Cameras")', LOW);
        await stage.hold(0.2);
        await settle(stage);
        await stage.hold(1.8);
      }
    })
  }
};
