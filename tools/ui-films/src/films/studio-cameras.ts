import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import type { Stage, Staging } from '../stage.ts';
import { holdBack, letGo } from '../answers.ts';
import { allowed, CAMERAS, keepCameras, openKept, PRESETS, type Neighbour } from '../cameras.ts';
import { openStudio } from '../studio.ts';
import { answer } from '../studio-world.ts';
import {
  ALERT,
  arrival,
  bringTo,
  choose,
  DIALOG,
  dialogsOver,
  mark,
  marked,
  OPENED,
  PAGE,
  PANE,
  retype,
  without
} from '../studio-parts.ts';

// The cameras an organisation has: their list, adding one by hand or as an agent finds it, and a camera's own page.

const press = { across: 0.75, down: 0.7 };
const NAME = 'Badger overhead';
/** The page's own things alone, and what opens beside them. */
const alone: Staging = { parts: [{ at: PAGE }, ...OPENED], nudge: [2, 4] };

/** What is left out of the cameras' page and a camera's: all but its cards, or its picture with what moves it. */
const ELSE = `${PAGE} > section:not(:has(canvas, [data-slot="skeleton"]))`;
const ACTIONS = `${PAGE} > header > :nth-child(2)`;
export const NOT_USED = `${ELSE}, ${PAGE} > a { display: none !important }`;

/** The page only as wide as a film needs, its cards `across` to a row and each no more than its name and picture. */
export const narrow = (width: number, across = 1) => `
  ${PAGE} { max-width: ${width}px !important; margin-left: 0 !important; padding: 12px !important; gap: 20px !important }
  :has(> article) { grid-template-columns: repeat(${across}, minmax(0, 1fr)) !important; gap: 20px !important }
  article { gap: 10px !important }`;
const NO_DIAGRAM = 'article > :nth-child(n + 4) { display: none !important }';
export const NO_CHART = 'article > :nth-child(n + 3) { display: none !important }';

const FORM = `${DIALOG} [data-slot="field-group"]`;
/** What a film of adding a camera needn't show of the dialog, by where it is in the form. */
export const FORM_ROWS = {
  words: `${DIALOG} [data-slot="field-description"], ${DIALOG} [data-slot="dialog-description"]`,
  found: `${FORM} > :not([data-slot]):has(button > svg)`,
  network: `${FORM} > .grid-cols-2:has(select)`,
  credentials: `${FORM} > .grid-cols-2:not(:has(select)), ${DIALOG} [data-slot="field-separator"]`,
  edges: `${DIALOG} [data-slot="dialog-header"], ${DIALOG} [data-slot="dialog-footer"], ${DIALOG} [data-slot="dialog-close"]`
};

const card = (name: string) => `article:has(a:text-is("${name}"))`;
export const inDialog = (label: string) => `${DIALOG} [data-slot="field"]:has(> label:text-is("${label}")) input`;

const presets = { [CAMERAS.badger]: PRESETS };

/** What the agent at the hilltop hears, none of it added yet. */
export const heardAt = (n: number, name: string, model: string): Neighbour => ({
  kind: 'axis',
  address: `192.168.10.${n}`,
  webUrl: `http://192.168.10.${n}/`,
  name,
  model,
  serialNumber: `B8A44F0000${n}`,
  rtspPort: 554,
  via: ['bonjour'],
  seenAt: '2026-06-01T10:29:00.000Z'
});
const OTTERS = heardAt(41, 'Otter holt', 'AXIS Q6135-LE');
const OWLS = heardAt(52, 'Barn owl box', 'AXIS P3265-LVE');

export const hears = (page: Page, neighbours: Neighbour[], after = 0) =>
  page.evaluate(
    ([heard, ms]) => {
      globalThis.filmNeighbours = heard;
      globalThis.filmNeighboursIn = ms;
    },
    [neighbours, after] as const
  );

/** Presses what sends a dialog, waits on it a moment, and lets it through. */
export async function send(stage: Stage, button: string) {
  await stage.click(button, press);
  await stage.hold(0.8);
  await answer(stage.page);
}

/**
 * Opens the cameras' page by way of the agents', whose list the dialog that adds a camera needs: read only as it
 * opens, the page beneath would go blank for as long as that took.
 */
export async function openCameras(page: Page, only?: string[]) {
  await openKept(page, '/agents', 'text=riverside-pi-1', { only });
  await page.locator(`${PANE} a:has-text("Cameras")`).click();
  await page.mouse.move(5, 5);
  await page.locator(card('Capybara east')).waitFor();
  await page.waitForTimeout(3000);
}

/** Goes on until the dialog the page has gone to is there, and looks at it. */
export async function lookOnceOpen(stage: Stage) {
  for (let tries = 0; tries < 40 && (await stage.page.locator(DIALOG).count()) === 0; tries++) await stage.hold(0.05);
  await stage.look(DIALOG, -0.2);
}

/** What a film uses of the dialog a camera is added in, with what the agents have found. */
const adding = (film: Pick<Film, 'covers' | 'play'>, ...hidden: string[]): Film => ({
  app: 'studio',
  viewport: { width: 900, height: 960 },
  start: [600, 560],
  staging: { parts: [{ at: DIALOG, as: 'card' }], nudge: [4, 6] },
  open: async page => {
    await keepCameras(page);
    // Set as the page begins, after what readies its agents.
    await page.addInitScript(heard => (globalThis.filmNeighbours = heard), [OTTERS, OWLS]);
    await openStudio(page, '/cameras/new', 'text=Found on your networks');
    // What has the focus as it opens may be left out, and would hand it on.
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await without(page, FORM_ROWS.edges, ...hidden);
  },
  ...film
});

/** A film of things on the badgers' camera's page, by the names `ready` marks them with, and what opens under them. */
const onPage = (
  parts: string[],
  ready: (page: Page) => Promise<void>,
  film: Pick<Film, 'covers' | 'play'> & Partial<Film>
): Film => ({
  app: 'studio',
  viewport: { width: 760, height: 760 },
  start: [560, 200],
  staging: { parts: [...parts.map(name => ({ at: marked(name) })), ...OPENED], nudge: [4, 6] },
  open: async page => {
    await openKept(page, `/cameras/${CAMERAS.badger}`, '[aria-label="Zoom"]', { presets });
    await ready(page);
  },
  ...film
});

const ROW = marked('row');
const STATE = 'select[aria-label^="State of"]';

/** Leaves one of the rows there are to manage the camera by, and has its dialogs open over it. */
const rowAlone = (title: string) => async (page: Page) => {
  await mark(page, `[data-slot="item"]:has(:text-is("${title}"))`, 'row');
  await page.addStyleTag({ content: `${ROW} { width: 460px !important }` });
  await bringTo(page, ROW, 60);
  await dialogsOver(page, ROW);
};

/** A film of one of the things there are to manage about the camera, and the dialog it is done in. */
const managing = (
  covers: string,
  title: string,
  button: string,
  play: (stage: Stage) => Promise<void>,
  opened = DIALOG
): Film =>
  onPage(['row'], rowAlone(title), {
    covers: [covers],
    play: async stage => {
      await stage.hold(0.4);
      await stage.click(`${ROW} button:text-is("${button}")`, { ...press, seconds: 0.7 });
      await stage.look(opened, -0.3);
      await stage.hold(0.8);
      await play(stage);
      await stage.look(ROW);
      await stage.hold(1.7);
    }
  });

/** One of the camera's facts, by what it is called. */
const fact = (name: string) => `dl > div:has(dt:text-is("${name}"))`;

/** The way to the cameras in the sidebar, and their page once it is there. */
const NAV = { at: `${PANE} nav a[href$="/cameras"], ${PANE} [data-slot^="sidebar"] a[href$="/cameras"]` };
const LIST = { at: `${PAGE}:has(> header a[href$="/cameras/new"])` };

export const area: Area = {
  films: {
    'cameras-arrive': arrival(['cameras-page-load'], {
      link: 'Cameras',
      ready: card('Capybara east'),
      reads: ['/cameras', '/streams'],
      from: ['/shows', '[data-slot="item"]'],
      world: page => keepCameras(page, { only: [CAMERAS.capybara, CAMERAS.kestrel] }),
      only: { parts: [NAV, LIST], hide: `${narrow(640, 2)} ${NO_DIAGRAM} ${ELSE} { display: none !important }` }
    }),
    'cameras-none': arrival(['cameras-empty'], {
      link: 'Cameras',
      ready: 'text=No cameras yet',
      reads: ['/cameras', '/streams'],
      from: ['/shows', '[data-slot="item"]'],
      world: page => keepCameras(page, { only: [] }),
      only: { parts: [NAV, LIST], hide: `${narrow(560)} ${NOT_USED}` }
    }),
    'camera-live-card': {
      app: 'studio',
      covers: ['camera-card-live'],
      viewport: { width: 860, height: 900 },
      start: [800, 860],
      staging: { parts: [{ at: marked('card') }], noPointer: true },
      open: async page => {
        await openKept(page, '/cameras', card(NAME));
        await page.addStyleTag({ content: narrow(480) });
        await mark(page, card(NAME), 'card');
        await bringTo(page, marked('card'), 40);
        await page.evaluate(() => {
          globalThis.filmCameras.get('Badger overhead')!.drive.pan = 0.12;
        });
      },
      play: async stage => {
        await stage.hold(1.2);
        // Its traffic is read again every half a minute: the film goes on from just before each time.
        for (let i = 0; i < 3; i++) {
          await stage.page.clock.runFor(28_800);
          await stage.page.waitForTimeout(150);
          await stage.hold(1.2);
        }
      }
    },
    'cameras-in-sync': {
      app: 'studio',
      covers: ['cameras-in-sync'],
      viewport: { width: 1500, height: 900 },
      start: [1400, 860],
      staging: { parts: [{ at: '[data-film-picture]' }], noPointer: true },
      open: async page => {
        await page.addInitScript(() => {
          globalThis.filmBehind = [120, 1300, 480, 900];
        });
        await openKept(page, '/cameras', card(NAME), {
          only: [CAMERAS.capybara, CAMERAS.kestrel, CAMERAS.flamingo, CAMERAS.badger]
        });
        // Only the pictures, close together: the cards are long, and only two of them fit the window.
        await page.addStyleTag({
          content: 'article > :not(:has(canvas)) { display: none !important } :has(> article) { gap: 20px !important }'
        });
        await bringTo(page, 'article', 40);
        await page.waitForTimeout(300);
      },
      play: async stage => {
        await stage.hold(1.4);
        await stage.page.evaluate(() => globalThis.filmPlayers?.forEach(player => player.advertise()));
        await stage.hold(4.2);
      }
    },
    'camera-open': {
      app: 'studio',
      covers: ['camera-card-open', 'camera-page-load'],
      viewport: { width: 1280, height: 720 },
      start: [620, 260],
      staging: alone,
      open: async page => {
        await openKept(page, '/cameras', card(NAME), { only: [CAMERAS.badger], presets });
        await holdBack(page, 'control', 'POST', /\/cameras\/[^/]+\/control$/u, allowed);
        await page.addStyleTag({
          content: `${narrow(504)} ${NO_CHART} ${NOT_USED} ${ACTIONS}, ${PAGE}:has(article) > header { display: none !important }
            ${PAGE} > header { margin: 0 !important } ${PAGE} > section > p { display: none !important }`
        });
        await page.waitForTimeout(300);
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(`${card(NAME)} a:text-is("${NAME}")`, { ...press, seconds: 0.9 });
        await stage.hold(1.5);
        await letGo(stage.page, 'control');
        await stage.hold(1.8);
      }
    },
    'camera-add': {
      app: 'studio',
      covers: ['add-camera-flow'],
      viewport: { width: 1280, height: 760 },
      start: [520, 260],
      staging: alone,
      open: async page => {
        await openCameras(page, [CAMERAS.capybara]);
        await page.addStyleTag({
          content: `${narrow(330)} ${NO_CHART} ${NOT_USED} ${PAGE} > header > :first-child { display: none !important }`
        });
        // The words over the credentials break a line with the dialog's colour, which would be a patch with no dialog.
        await page.addStyleTag({
          content: `${DIALOG} [data-slot="field-separator"] > :first-child { visibility: hidden }
            ${DIALOG} [data-slot="field-separator-content"] { background: none !important }`
        });
        await without(page, FORM_ROWS.words, FORM_ROWS.found, FORM_ROWS.network);
        await dialogsOver(page, PAGE);
      },
      play: async stage => {
        const fill = async (label: string, text: string) => {
          await stage.click(inDialog(label), { across: 0.3, down: 0.6, seconds: 0.45 });
          await stage.hold(0.1);
          await stage.type(text, 0.035);
          await stage.hold(0.15);
        };
        await stage.hold(0.5);
        await stage.click('a:has-text("Add camera")', press);
        await lookOnceOpen(stage);
        await stage.hold(0.9);
        await fill('Name', 'Otter holt');
        await fill('Web address', 'http://192.168.10.41');
        await fill('RTSP port', '554');
        await fill('Resolutions', '1920x1080, 1280x720');
        await fill('Username', 'studio');
        await fill('Password', 'made-up-word');
        await send(stage, `${DIALOG} button:has-text("Add camera")`);
        await stage.look(PAGE);
        await stage.hold(2.4);
      }
    },
    'cameras-found': {
      app: 'studio',
      covers: ['found-cameras-search'],
      viewport: { width: 1280, height: 900 },
      start: [520, 160],
      staging: alone,
      open: async page => {
        await openCameras(page);
        await page.addStyleTag({
          content: `${narrow(330)} ${NOT_USED} ${PAGE} > :has(> article), ${PAGE} > header > :first-child { display: none !important }`
        });
        await without(
          page,
          FORM_ROWS.credentials,
          `${DIALOG} [data-slot="field-description"]`,
          `${FORM} > :nth-child(n + 5)`
        );
        await dialogsOver(page, 'a:has-text("Add camera")');
        await hears(page, [OTTERS, OWLS], 2400);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('a:has-text("Add camera")', press);
        await lookOnceOpen(stage);
        // Off the words of what has opened under it.
        await stage.move(await stage.at(DIALOG, 1.12, 0.6), 0.5);
        // What is found has it grow.
        await stage.hold(2.2);
        await stage.look(DIALOG);
        await stage.hold(1.9);
      }
    },
    'camera-pick-found': adding(
      {
        covers: ['found-camera-pick'],
        play: async stage => {
          await stage.hold(0.5);
          await stage.click(`${DIALOG} button:has-text("Otter holt")`, { across: 0.6, seconds: 0.8 });
          await stage.hold(1.5);
          await stage.click(`${DIALOG} button:has-text("Barn owl box")`, { across: 0.6 });
          await stage.hold(1.7);
        }
      },
      FORM_ROWS.words,
      FORM_ROWS.credentials
    ),
    'cameras-look-again': adding(
      {
        covers: ['found-cameras-look-again'],
        play: async stage => {
          const another = heardAt(63, 'Heron pool', 'AXIS M5526-E');
          await hears(stage.page, [OTTERS, OWLS, another], 1500);
          await stage.hold(0.5);
          await stage.click(`${DIALOG} button:has-text("Look again")`, { ...press, seconds: 0.8 });
          await stage.hold(3.2);
        }
      },
      `${FORM} > :not(:has(button > svg))`,
      `${FORM} > [data-slot]`
    ),
    'camera-driver': adding(
      {
        covers: ['camera-driver-switch'],
        play: async stage => {
          await stage.hold(0.5);
          await stage.click('label[for="driver-rtsp"]', { across: 0.6, down: 0.6, seconds: 0.8 });
          await stage.hold(1.5);
          await stage.click('label[for="driver-axis"]', { across: 0.6, down: 0.6 });
          await stage.hold(1.3);
        }
      },
      FORM_ROWS.found,
      FORM_ROWS.network,
      FORM_ROWS.credentials,
      `${FORM} > :nth-child(2)`
    ),
    'camera-rename': managing('camera-rename-move', 'Name and network', 'Edit', async stage => {
      await retype(stage, inDialog('Name'), 'Badger sett');
      await stage.hold(0.4);
      await send(stage, `${DIALOG} button:has-text("Save")`);
    }),
    'camera-reach': onPage(
      ['facts', 'row'],
      async page => {
        await mark(page, fact('Web address'), 'facts');
        await rowAlone('How it’s reached')(page);
        await without(page, FORM_ROWS.words, `${DIALOG} .grid:has(> [data-slot="field"])`);
        // The fact it changes, over the row it is changed from.
        await page.locator(marked('facts')).evaluate(element => {
          Object.assign(element.style, { position: 'fixed', zIndex: '1', left: '137px', top: '8px', width: '300px' });
        });
      },
      {
        covers: ['camera-edit-reach'],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(`${ROW} button:text-is("Edit")`, { ...press, seconds: 0.7 });
          await stage.look(DIALOG, -0.3);
          await stage.hold(0.8);
          await retype(stage, inDialog('Web address'), 'http://192.168.20.88', 0.05);
          await stage.hold(0.3);
          await send(stage, `${DIALOG} button:has-text("Save")`);
          await stage.look(ROW);
          await stage.hold(1.8);
        }
      }
    ),
    'camera-state': onPage(
      ['said', 'row'],
      async page => {
        await mark(page, `${PAGE} > header [data-slot="badge"]`, 'badge');
        await page.locator(marked('badge')).evaluate(badge => (badge.parentElement!.dataset.film = 'said'));
        await mark(page, `[data-slot="item"]:has(${STATE})`, 'row');
        await page.addStyleTag({ content: `${ROW} { width: 460px !important }` });
        await bringTo(page, ROW, 100);
        // What the page says of its state at its top, under the row it is chosen in.
        const row = (await page.locator(ROW).boundingBox())!;
        await page.locator(marked('said')).evaluate((element, { x, y, height }) => {
          const place = { left: `${x + 4}px`, top: `${y + height + 16}px`, width: '460px' };
          Object.assign(element.style, { position: 'fixed', zIndex: '1', ...place });
        }, row);
      },
      {
        covers: ['camera-state-change'],
        play: async stage => {
          await stage.hold(0.4);
          await choose(stage, STATE, 'locked', 0.7);
          await stage.hold(0.3);
          await answer(stage.page);
          await stage.hold(1.5);
          await choose(stage, STATE, 'enabled', 0.3);
          await stage.hold(0.3);
          await answer(stage.page);
          await stage.hold(1.3);
        }
      }
    ),
    'camera-chat-names': managing('camera-chat-names', 'Names in chat', 'Edit', async stage => {
      await stage.click(inDialog('Also called'), { across: 0.4, down: 0.6 });
      await stage.hold(0.2);
      await stage.type('sett, night cam', 0.08);
      await stage.hold(0.6);
      await send(stage, `${DIALOG} button:has-text("Save")`);
    }),
    'camera-credentials-replace': managing('camera-credentials-replace', 'Credentials', 'Replace', async stage => {
      await stage.click(inDialog('Username'), { across: 0.4, down: 0.6 });
      await stage.type('studio');
      await stage.click(inDialog('Password'), { across: 0.4, down: 0.6 });
      await stage.type('made-up-word');
      await stage.hold(0.3);
      await send(stage, `${DIALOG} button:has-text("Save")`);
    }),
    'camera-credentials-clear': managing(
      'camera-credentials-clear',
      'Credentials',
      'Clear',
      async stage => {
        await stage.hold(0.3);
        await send(stage, `${ALERT} button:text-is("Clear")`);
      },
      ALERT
    ),
    'camera-delete': {
      ...onPage(
        ['row'],
        async page => {
          await page.addStyleTag({
            content: `${narrow(560, 2)} ${NO_CHART} article:nth-child(n + 3) { display: none !important }`
          });
          await rowAlone('Delete camera')(page);
        },
        {
          covers: ['camera-delete'],
          play: async stage => {
            await stage.hold(0.5);
            await stage.click(`${ROW} button`, press);
            await stage.look(ALERT, -0.3);
            await stage.hold(1);
            await send(stage, `${ALERT} button:text-is("Delete")`);
            await stage.move([700, 420], 0.5);
            await stage.hold(1.9);
          }
        }
      ),
      staging: { parts: [{ at: ROW }, { at: `${PAGE}:has(article) > header h1` }, { at: 'article' }, ...OPENED] }
    },
    'camera-copy-id': onPage(
      ['fact'],
      async page => {
        await mark(page, fact('Public ID'), 'fact');
        await bringTo(page, marked('fact'), 200);
      },
      {
        covers: ['camera-copy-public-id'],
        start: [400, 300],
        play: async stage => {
          const copy = '[aria-label="Copy public ID"]';
          await stage.hold(0.4);
          await stage.click(copy, { across: 0.6, down: 0.65, seconds: 0.8 });
          await stage.hold(2.2);
        }
      }
    ),
    'camera-delivery': {
      app: 'studio',
      covers: ['camera-delivery-list'],
      viewport: { width: 1280, height: 720 },
      start: [620, 230],
      staging: {
        parts: [
          { at: marked('section') },
          { at: `${PAGE}:has([role="tab"]) > header` },
          { at: `${PAGE} > * [data-slot="page-tabs-bar"]` }
        ]
      },
      open: async page => {
        await openKept(page, `/cameras/${CAMERAS.badger}`, '[aria-label="Zoom"]', { presets });
        await mark(page, 'section:has(h2:text-is("Delivery"))', 'section');
        await page.addStyleTag({
          content: `${narrow(600)} ${PAGE} > a, ${PAGE}:has(${marked('section')}) > :not(${marked('section')}) { display: none !important }`
        });
        await page.waitForTimeout(300);
      },
      play: async stage => {
        await stage.hold(1.4);
        await stage.click('a:text-is("Stream settings")', { ...press, seconds: 0.8 });
        await stage.hold(2);
      }
    },
    'camera-addresses': {
      app: 'studio',
      covers: ['camera-reported-addresses'],
      viewport: { width: 760, height: 640 },
      start: [560, 600],
      staging: { parts: [{ at: marked('section') }], noPointer: true },
      open: async page => {
        const path = `/devices/${CAMERAS.badger}/addresses`;
        const world = await keepCameras(page, { presets });
        const reported = (address: string, on: string, preferred: boolean) => ({
          address,
          interface: on,
          preferred,
          reportedAt: '2026-06-01T10:18:00.000Z'
        });
        world.serve(path, () => ({
          addresses: [
            reported('192.168.20.14', 'eth0', true),
            reported('fd12:9a4c::14', 'eth0', false),
            reported('169.254.31.7', 'eth0:avahi', false)
          ]
        }));
        world.wait(path);
        await openStudio(page, `/cameras/${CAMERAS.badger}`, '[aria-label="Zoom"]');
        await mark(page, 'section:has(h2:text-is("Reported addresses"))', 'section');
        await page.addStyleTag({ content: `${narrow(480)} ${marked('section')} h2 + p { display: none !important }` });
        await bringTo(page, marked('section'), 60);
      },
      play: async stage => {
        await stage.hold(1.4);
        await answer(stage.page);
        await stage.hold(1.8);
      }
    }
  }
};
