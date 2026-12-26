import type { Page } from 'playwright';
import { withAgent } from '../agents.ts';
import type { Area, Film } from '../film.ts';
import { isolated, press } from '../isolated.ts';
import { FOX, openSimulator } from '../simulator.ts';
import type { Stage } from '../stage.ts';
import { Streams } from '../streams.ts';
import { openStudio } from '../studio.ts';
import { HILLTOP, HILLTOP_PI, Site } from '../studio-infrastructure.ts';
import { DIALOG, dialogsOver, marked, PAGE, POPOVER, SELECT, without } from '../studio-parts.ts';
import { desk, takes } from '../studio-shows.ts';
import { madeId, World } from '../studio-world.ts';
import { FORM_ROWS, openCameras } from './studio-cameras.ts';

// The pieces every page is made of, each close up where an app uses it. Those a film of a page's shows as well are
// covered there.

const ROW = 'main [data-slot="item-group"] > *';
const MEDIAMTX = '019e5295-3e7d-7a37-b0b7-05a3ba21cabf';
const CARD = 'section.bg-card';
const SPINNER_PAGE = `/agents/${HILLTOP_PI}`;

/** The simulator's app answers. */
const settle = (page: Page) => page.waitForTimeout(120);

/** A film of one of the lines under a simulated camera's "Advanced". */
const line = (label: string, film: Pick<Film, 'covers' | 'start' | 'play'>): Film => ({
  ...film,
  app: 'simulator',
  viewport: { width: 560, height: 700 },
  staging: {
    parts: [{ at: `${CARD} [data-slot="collapsible-content"] div:has(> [aria-label="${label}"])` }],
    sheet: 18
  },
  open: async page => {
    await openSimulator(page, { cameras: [FOX] });
    await page.locator(`${CARD} [data-slot="collapsible-trigger"]`).click();
    await page.waitForTimeout(300);
  }
});

const NAMED = `${marked('row')} [data-slot="item-title"]`;
const RENAME = `${marked('row')} ${marked('rename')}`;
const OPENER = `${marked('row')} ${marked('opener')}`;

/** Holds, then presses something at a corner of it, clear of its words. */
async function presses(stage: Stage, selector: string, before: number, seconds = 0.6) {
  await stage.hold(before);
  await stage.click(selector, { ...press, seconds });
}

export const area: Area = {
  films: {
    'dialog-opens': isolated({
      covers: ['ui-dialog'],
      path: '/networks',
      ready: ROW,
      names: { row: [ROW, 'Hilltop'], rename: ['[data-slot="item"] button', /^Rename$/u] },
      parts: [NAMED, RENAME],
      world: async page => (await Site.over(page)).only('networks', HILLTOP),
      viewport: { width: 640, height: 460 },
      start: [330, 150],
      play: async stage => {
        await presses(stage, RENAME, 0.4);
        await presses(stage, `${DIALOG} [data-slot="dialog-close"]:has(svg)`, 0.9);
        await presses(stage, RENAME, 0.8);
        await stage.hold(1.1);
        await stage.page.keyboard.press('Escape');
        await stage.hold(1);
      }
    }),
    'popover-opens': desk({
      covers: ['ui-popover'],
      controls: ['sound'],
      below: 130,
      start: [520, 370],
      play: async stage => {
        const opener = '[aria-label^="Sound of The show"]';
        await stage.hold(0.4);
        await stage.click(opener, { across: 0.6, down: 0.7, seconds: 0.6 });
        await stage.hold(1.2);
        await stage.page.keyboard.press('Escape');
        await stage.hold(0.8);
        await stage.press();
        await stage.page.locator(POPOVER).waitFor();
        await stage.hold(1.2);
        // Beside it, where there is nothing.
        const [x, y] = await stage.at(opener);
        await stage.move([x - 40, y - 34], 0.5);
        await stage.press();
        await stage.hold(1);
      }
    }),
    'select-opens': desk({
      covers: ['ui-select'],
      controls: ['layout'],
      below: 190,
      start: [520, 420],
      play: async stage => {
        const item = (name: string) => `${SELECT} [data-slot="select-item"]:has-text("${name}")`;
        await presses(stage, 'aside [aria-label="Layout"]', 0.4);
        await stage.hold(0.5);
        for (const name of ['4 cam', '3 cam', '2 cam']) {
          await stage.move(await stage.at(item(name), 0.6, 0.6), 0.25);
          await stage.hold(0.25);
        }
        await stage.press();
        await takes(stage, 0.35);
        await stage.hold(1.4);
      }
    }),
    'toggle-group-choose': line('IR cut filter', {
      covers: ['ui-toggle-group'],
      start: [360, 520],
      play: async stage => {
        await stage.hold(0.4);
        for (const name of ['On', 'Off', 'Auto']) {
          await stage.click(`[aria-label="IR cut filter"] >> text="${name}"`, {
            across: 0.8,
            down: 0.8,
            seconds: 0.45
          });
          await settle(stage.page);
          await stage.hold(0.8);
        }
      }
    }),
    'switch-slides': line('IR light', {
      covers: ['ui-switch'],
      start: [330, 560],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="IR light"]', { across: 0.7, down: 0.75, seconds: 0.6 });
        await settle(stage.page);
        await stage.hold(1.1);
        await stage.press();
        await settle(stage.page);
        await stage.hold(1.1);
      }
    }),
    'radio-choose': {
      covers: ['ui-radio'],
      app: 'studio',
      viewport: { width: 860, height: 620 },
      start: [560, 420],
      staging: { parts: [{ at: `${DIALOG} [data-slot="radio-group"]` }], sheet: 18 },
      open: async page => {
        await openCameras(page);
        await without(page, FORM_ROWS.words, FORM_ROWS.found, FORM_ROWS.network, FORM_ROWS.credentials);
        await page.addStyleTag({ content: `${DIALOG} { width: 400px !important }` });
        await dialogsOver(page, PAGE);
        await page.locator('a:has-text("Add camera")').dispatchEvent('click');
        await page.locator(`${DIALOG} [data-slot="radio-group"]`).waitFor();
        await page.waitForTimeout(400);
      },
      play: async stage => {
        for (const name of ['RTSP', 'Axis'])
          await presses(stage, `${DIALOG} [data-slot="field-label"]:has([role="radio"]):has-text("${name}")`, 0.6);
        await stage.hold(1.2);
      }
    },
    'checkbox-tick': {
      covers: ['ui-checkbox'],
      app: 'studio',
      viewport: { width: 860, height: 1100 },
      start: [560, 420],
      staging: { parts: [{ at: marked('ticked') }], sheet: 18 },
      open: async page => {
        await Streams.over(page);
        await openStudio(page, '/streams/new', `${PAGE} form button[type="submit"]`);
        await page.addStyleTag({
          content: `${PAGE} form [data-slot="field-description"] { display: none !important }`
        });
        await page
          .locator(`${PAGE} form label:has([role="checkbox"]):has-text("Hilltop Enclosure MediaMTX")`)
          .first()
          .evaluate(label => {
            label.setAttribute('data-film', 'ticked');
            label.style.width = '360px';
          });
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(`${marked('ticked')} [role="checkbox"]`, { across: 0.6, down: 0.7, seconds: 0.6 });
        await stage.hold(1);
        await stage.press();
        await stage.hold(1);
      }
    },
    'collapsible-folds': isolated({
      covers: ['ui-collapsible'],
      path: '/gateways',
      ready: ROW,
      names: {
        row: [ROW, 'Hilltop Enclosure MediaMTX'],
        next: [ROW, 'Riverside MediaMTX'],
        opener: ['main button', 'Where it’s reachable']
      },
      parts: [
        NAMED,
        OPENER,
        `${marked('row')} [data-slot="collapsible-content"]`,
        `${marked('next')} [data-slot="item-title"]`
      ],
      viewport: { width: 540, height: 520 },
      start: [420, 220],
      // Only where it is reachable, without when each was said and what its settings use instead.
      arrange: page =>
        page
          .addStyleTag({
            content: `${marked('row')} [data-slot="item-description"], ${marked('row')} [data-slot="item-content"] > :nth-child(n + 2),
              ${marked('row')} [data-slot="collapsible-content"] :is(th, td):nth-child(n + 3),
              ${marked('row')} [data-slot="collapsible-content"] > :nth-child(n + 2) { display: none !important }`
          })
          .then(() => undefined),
      world: async page => {
        const site = await Site.over(page);
        site.only('networks', HILLTOP);
        site.only('gateways', 'conservationtv', MEDIAMTX);
        const gateway = site.find('gateways', MEDIAMTX);
        site.add('gateways', { ...gateway, id: madeId(1), name: 'Riverside MediaMTX' });
        const said = await World.read(`/gateways/${MEDIAMTX}/endpoints`);
        site.world.serve(`/gateways/${MEDIAMTX}/endpoints`, () => said);
      },
      play: async stage => {
        await presses(stage, OPENER, 0.4);
        await stage.hold(1.6);
        await stage.press();
        await stage.hold(1.2);
      }
    }),
    'spinner-turns': still(
      isolated({
        covers: ['ui-spinner'],
        path: SPINNER_PAGE,
        ready: 'text=Asking the agent',
        names: { now: ['main section', 'Right now'] },
        parts: [`${marked('now')} > :last-child`],
        world: async page => {
          await withAgent(page);
          await page.addInitScript(() => void (globalThis.filmSystemHeld = true));
        },
        arrange: page =>
          page.addStyleTag({ content: `${marked('now')} > :last-child { width: fit-content }` }).then(() => undefined),
        start: [0, 0],
        play: stage => stage.hold(3)
      })
    ),
    'brand-mark-sways': still({
      covers: ['ui-brand-mark-sway'],
      app: 'simulator',
      viewport: { width: 700, height: 400 },
      start: [0, 0],
      staging: { parts: [{ at: 'header .brand-mark-fill' }], sheet: 6, closest: 14 },
      open: page => openSimulator(page, { cameras: [FOX] }),
      // Six seconds each way.
      play: stage => stage.hold(12)
    })
  },
  leftOut: {
    'ui-native-select':
      'its list is the system’s own, which no page draws; the field and what it comes to say are in `camera-state` and `networks-active-agent`'
  }
};

/** A film of something that goes on by itself, with nothing pointed at. */
function still(film: Film): Film {
  return { ...film, staging: { ...film.staging, noPointer: true } };
}
