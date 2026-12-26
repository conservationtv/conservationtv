import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import type { Stage, Staging } from '../stage.ts';
import { holdBack, letGo } from '../answers.ts';
import { allowed, CAMERAS, keepCameras, openKept, PRESETS, type Neighbour } from '../cameras.ts';
import { openStudio } from '../studio.ts';
import { answer } from '../studio-world.ts';
import { ALERT, arrival, bringTo, DIALOG, mark, marked, OPENED, PANE, retype, room, ROOM } from '../studio-parts.ts';

// The cameras an organisation has: their list, adding one by hand or as an agent finds it, and a camera's own page.

const press = { across: 0.75, down: 0.7 };
const NAME = 'Badger overhead';
const pane: Staging = { parts: [{ at: PANE, as: 'card' }, ...OPENED], nudge: [2, 4], closest: 2.4 };
const wide = { width: 1280, height: 720 };
const card = (name: string) => `article:has(a:text-is("${name}"))`;
const inDialog = (label: string) => `${DIALOG} [data-slot="field"]:has(> label:text-is("${label}")) input`;

const presets = { [CAMERAS.badger]: PRESETS };

/** What the agent at the hilltop hears, none of it added yet. */
const heardAt = (n: number, name: string, model: string): Neighbour => ({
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

const hears = (page: Page, neighbours: Neighbour[], after = 0) =>
  page.evaluate(
    ([heard, ms]) => {
      globalThis.filmNeighbours = heard;
      globalThis.filmNeighboursIn = ms;
    },
    [neighbours, after] as const
  );

/** Presses what sends a dialog, waits on it a moment, and lets it through. */
async function send(stage: Stage, button: string) {
  await stage.click(button, press);
  await stage.hold(0.8);
  await answer(stage.page);
}

/**
 * Opens the cameras' page by way of the agents', whose list the dialog that adds a camera needs: read only as it
 * opens, the page beneath would go blank for as long as that took.
 */
async function openCameras(page: Page, only?: string[]) {
  await openKept(page, '/agents', 'text=riverside-pi-1', { only });
  await page.locator(`${PANE} a:has-text("Cameras")`).click();
  await page.mouse.move(5, 5);
  await page.locator(card('Capybara east')).waitFor();
  await page.waitForTimeout(3000);
}

/** Goes on until the dialog the page has gone to is there, and looks at it. */
async function lookOnceOpen(stage: Stage) {
  for (let tries = 0; tries < 40 && (await stage.page.locator(DIALOG).count()) === 0; tries++) await stage.hold(0.05);
  await stage.look(DIALOG, -0.2);
}

/** The dialog a camera is added in, alone, with what the agents have found in it. */
const adding = (film: Pick<Film, 'covers' | 'play'>): Film => ({
  app: 'studio',
  viewport: { width: 900, height: 960 },
  start: [780, 760],
  staging: { parts: [{ at: DIALOG, as: 'card' }], nudge: [4, 6] },
  open: async page => {
    await keepCameras(page);
    // Set as the page begins, after what readies its agents.
    await page.addInitScript(heard => (globalThis.filmNeighbours = heard), [OTTERS, OWLS]);
    await openStudio(page, '/cameras/new', 'text=Found on your networks');
  },
  ...film
});

/** A section of the badgers' camera's page by its heading, with what opens over it. */
const section = (
  heading: string,
  film: Pick<Film, 'covers' | 'play'> & Partial<Film>,
  { height = 640 } = {}
): Film => ({
  app: 'studio',
  viewport: { width: 940, height },
  start: [560, height - 40],
  staging: { parts: [{ at: marked('section') }, { at: ROOM }, ...OPENED], sheet: 22, nudge: [4, 6], closest: 2.6 },
  open: async page => {
    await openKept(page, `/cameras/${CAMERAS.badger}`, '[aria-label="Zoom"]', { presets });
    await mark(page, `section:has(h2:text-is("${heading}"))`, 'section');
    await bringTo(page, marked('section'), 40);
    await room(page, marked('section'));
  },
  ...film
});

const row = (title: string) => `${marked('section')} [data-slot="item"]:has(:text-is("${title}"))`;
const rowButton = (title: string, label: string) => `${row(title)} button:text-is("${label}")`;

/** A film of one of the things there are to manage about the camera, and the dialog it is done in. */
const managing = (
  covers: string,
  title: string,
  button: string,
  play: (stage: Stage) => Promise<void>,
  opened = DIALOG
): Film =>
  section('Manage', {
    covers: [covers],
    play: async stage => {
      await stage.hold(0.4);
      await stage.click(rowButton(title, button), { ...press, seconds: 0.7 });
      await stage.look(opened, -0.3);
      await stage.hold(0.8);
      await play(stage);
      await stage.look(marked('section'));
      await stage.hold(1.7);
    }
  });

export const area: Area = {
  films: {
    'cameras-arrive': arrival(['cameras-page-load'], {
      link: 'Cameras',
      ready: card('Capybara east'),
      reads: ['/cameras', '/streams'],
      from: ['/shows', '[data-slot="item"]'],
      world: page => keepCameras(page)
    }),
    'cameras-none': arrival(['cameras-empty'], {
      link: 'Cameras',
      ready: 'text=No cameras yet',
      reads: ['/cameras', '/streams'],
      from: ['/shows', '[data-slot="item"]'],
      world: page => keepCameras(page, { only: [] })
    }),
    'camera-live-card': {
      app: 'studio',
      covers: ['camera-card-live'],
      viewport: { width: 860, height: 900 },
      start: [800, 860],
      staging: { parts: [{ at: marked('card') }], sheet: 24, noPointer: true },
      open: async page => {
        await openKept(page, '/cameras', card(NAME));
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
      staging: { parts: [{ at: '[data-film-picture]' }], sheet: 20, noPointer: true },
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
      viewport: wide,
      start: [900, 560],
      staging: pane,
      open: async page => {
        await openKept(page, '/cameras', card(NAME), { only: [CAMERAS.badger], presets });
        await holdBack(page, 'control', 'POST', /\/cameras\/[^/]+\/control$/u, allowed);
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
      viewport: { width: 1440, height: 900 },
      start: [900, 500],
      staging: pane,
      open: async page => {
        await openCameras(page, [CAMERAS.capybara]);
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
        await stage.look(PANE);
        await stage.hold(2.4);
      }
    },
    'cameras-found': {
      app: 'studio',
      covers: ['found-cameras-search'],
      viewport: { width: 1280, height: 900 },
      start: [800, 460],
      staging: pane,
      open: async page => {
        await openCameras(page);
        await hears(page, [OTTERS, OWLS], 2400);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('a:has-text("Add camera")', press);
        await lookOnceOpen(stage);
        await stage.hold(4.6);
      }
    },
    'camera-pick-found': adding({
      covers: ['found-camera-pick'],
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(`${DIALOG} button:has-text("Otter holt")`, { across: 0.6, seconds: 0.8 });
        await stage.hold(1.5);
        await stage.click(`${DIALOG} button:has-text("Barn owl box")`, { across: 0.6 });
        await stage.hold(1.7);
      }
    }),
    'cameras-look-again': adding({
      covers: ['found-cameras-look-again'],
      play: async stage => {
        const another = heardAt(63, 'Heron pool', 'AXIS M5526-E');
        await hears(stage.page, [OTTERS, OWLS, another], 1500);
        await stage.hold(0.5);
        await stage.click(`${DIALOG} button:has-text("Look again")`, { ...press, seconds: 0.8 });
        await stage.hold(3.2);
      }
    }),
    'camera-driver': adding({
      covers: ['camera-driver-switch'],
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('label[for="driver-rtsp"]', { across: 0.6, down: 0.6, seconds: 0.8 });
        await stage.hold(1.5);
        await stage.click('label[for="driver-axis"]', { across: 0.6, down: 0.6 });
        await stage.hold(1.3);
      }
    }),
    'camera-rename': managing('camera-rename-move', 'Name and network', 'Edit', async stage => {
      await retype(stage, inDialog('Name'), 'Badger sett');
      await stage.hold(0.4);
      await send(stage, `${DIALOG} button:has-text("Save")`);
    }),
    'camera-reach': section(
      'About',
      {
        covers: ['camera-edit-reach'],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click('[data-slot="item"]:has(:text-is("How it’s reached")) button:text-is("Edit")', {
            ...press,
            seconds: 0.7
          });
          await stage.look(DIALOG, -0.3);
          await stage.hold(0.8);
          await retype(stage, inDialog('Web address'), 'http://192.168.20.88', 0.05);
          await stage.hold(0.3);
          await send(stage, `${DIALOG} button:has-text("Save")`);
          await stage.look(marked('section'));
          await stage.hold(1.8);
        },
        staging: {
          parts: [{ at: marked('section') }, { at: marked('reach') }, ...OPENED],
          sheet: 22,
          nudge: [4, 6],
          closest: 2.6
        },
        open: async page => {
          await openKept(page, `/cameras/${CAMERAS.badger}`, '[aria-label="Zoom"]', { presets });
          await mark(page, 'section:has(h2:text-is("About"))', 'section');
          await mark(page, '[data-slot="item"]:has(:text-is("How it’s reached"))', 'reach');
          // What is between the camera's facts and the row they are changed from is left out.
          await page.addStyleTag({
            content: `${marked('section')} + section, section:has(${marked('reach')}) > :first-child, section:has(${marked('reach')}) [data-slot="item"]:not(${marked('reach')}) { display: none !important }`
          });
          await bringTo(page, marked('section'), 60);
        }
      },
      { height: 760 }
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
      app: 'studio',
      covers: ['camera-delete'],
      viewport: wide,
      start: [800, 300],
      staging: pane,
      open: async page => {
        await openKept(page, `/cameras/${CAMERAS.badger}`, '[aria-label="Zoom"]', { presets });
        await page.locator('text=Delete camera').scrollIntoViewIfNeeded();
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('[data-slot="item"]:has-text("Delete camera") button', press);
        await stage.look(ALERT, -0.3);
        await stage.hold(1);
        await send(stage, `${ALERT} button:text-is("Delete")`);
        await stage.look(PANE);
        await stage.hold(2);
      }
    },
    'camera-copy-id': section('About', {
      covers: ['camera-copy-public-id'],
      play: async stage => {
        const copy = '[aria-label="Copy public ID"]';
        await stage.hold(0.4);
        await stage.look(`${marked('section')} :has(> ${copy})`);
        await stage.click(copy, { across: 0.6, down: 0.65, seconds: 0.8 });
        await stage.hold(2.2);
      }
    }),
    'camera-delivery': {
      app: 'studio',
      covers: ['camera-delivery-list'],
      viewport: wide,
      start: [760, 430],
      staging: pane,
      open: async page => {
        await openKept(page, `/cameras/${CAMERAS.badger}`, '[aria-label="Zoom"]', { presets });
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.scroll(640, 1.2);
        await stage.hold(1);
        await stage.click('a:text-is("Stream settings")', { ...press, seconds: 0.8 });
        await stage.hold(2);
      }
    },
    'camera-addresses': section('Reported addresses', {
      covers: ['camera-reported-addresses'],
      staging: { parts: [{ at: marked('section') }, { at: ROOM }], sheet: 22, noPointer: true },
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
        await openKeptAt(page);
      },
      play: async stage => {
        await stage.hold(1.4);
        await answer(stage.page);
        await stage.hold(1.8);
      }
    })
  },
  leftOut: {
    'camera-state-change': 'It is a native select, whose list the system draws.'
  }
};

/** Brings the addresses of the camera's page into view as they are waited for. */
async function openKeptAt(page: Page) {
  await openStudio(page, `/cameras/${CAMERAS.badger}`, '[aria-label="Zoom"]');
  await mark(page, 'section:has(h2:text-is("Reported addresses"))', 'section');
  await bringTo(page, marked('section'), 40);
  await room(page, marked('section'), { below: 110 });
}
