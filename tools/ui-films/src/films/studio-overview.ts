import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import type { Stage } from '../stage.ts';
import { openArriving, openStudio, ORGANISATION, SHOW } from '../studio.ts';
import {
  choose,
  isolate,
  ISOLATED,
  mark,
  marked,
  MENU,
  readAhead,
  SAID,
  SMALL,
  TITLE,
  without
} from '../studio-parts.ts';
import { OUTPUT } from '../studio-outputs.ts';
import { serveShows, takes, type ShowOptions } from '../studio-shows.ts';
import { answer, reread, World } from '../studio-world.ts';

/* oxlint-disable typescript/no-explicit-any -- the API's own shapes, which the app holds them to as it reads them. */
type Json = any;

const TWITCH = '019a6e36-b3ee-762f-a18d-26fe4f5d8d9a';
const press = { across: 0.8, down: 0.75 };

// Wide enough for the signal map, whose cards these are.
const WIDE = { width: 1280, height: 560 };
const CARD = '[data-variant="card"]:has([aria-label="Output"]):visible';
/** A card's show: its layout, its slots and the rest of its lineup. */
const CONTROLS = `${CARD} > :nth-child(2)`;
const OTHERS = `${marked('kept')} button:has-text("Other sources")`;
const slot = (index: number) => `${marked('kept')} [aria-label^="Slot ${index}:"]`;
const handle = (name: string) => `[aria-label^="${name}: drag onto a slot"]`;

/** A film of the first broadcast's card, or of what a selector finds in it, with room under it for what opens. */
function card(covers: string[], play: Film['play'], { at = CONTROLS, below = 0, options }: Card = {}): Film {
  return {
    app: 'studio',
    covers,
    viewport: WIDE,
    start: [888, 330],
    staging: { ...ISOLATED, parts: [...ISOLATED.parts, { at: '.lineup-ghost' }] },
    open: async page => {
      await serveShows(page, options);
      await openStudio(page, '', OTHER_SOURCES);
      await isolate(page, at, { below });
    },
    play
  };
}
interface Card {
  at?: string;
  below?: number;
  options?: ShowOptions;
}
const OTHER_SOURCES = 'button:has-text("Other sources"):visible';

/** A film of a link in a card's header, and the title of the page it opens. */
const link = (label: string, path: string, there: string): Film => ({
  app: 'studio',
  covers: ['overview-broadcast-links'],
  viewport: { width: 1280, height: 400 },
  start: [900, 330],
  staging: {
    ...ISOLATED,
    sheetAll: true,
    parts: [...ISOLATED.parts, { at: `main:not(:has(${marked('kept')})) ${TITLE.slice(5)}` }]
  },
  open: async page => {
    await serveShows(page);
    await openStudio(page, '', OTHER_SOURCES);
    await readAhead(page, `/organisations/${ORGANISATION}${path}`, there, OTHER_SOURCES);
    await without(page, SAID);
    await mark(page, `${CARD} > :first-child`, 'kept');
  },
  play: async stage => {
    await stage.hold(0.5);
    await stage.click(`${marked('kept')} [aria-label="${label}"]`, { across: 0.65, down: 0.65, seconds: 0.8 });
    await stage.hold(1.6);
  }
});

/** What the week's metrics say of a channel: evenings on air, watched more towards their middle. */
function week(from: number, to: number, stepMs: number, live: boolean) {
  const points = [];
  for (let at = Math.ceil(from / stepMs) * stepMs; at < to; at += stepMs) {
    const hours = (at / 3_600_000) % 24;
    const day = Math.floor(at / 86_400_000);
    // The last quarter hour, for one that has just come on.
    const now = live && at + stepMs >= to;
    const on = hours >= 18 && hours < 22.5 + (day % 3) / 2;
    const middle = Math.sin(((hours - 18) / 5.5) * Math.PI);
    const viewers = now ? 86 : Math.max(0, middle) * (110 + (day % 4) * 28) + Math.sin(at / 1.7e6) * 7 + 14;
    points.push({
      at: new Date(at).toISOString(),
      on: on || now ? 1 : 0,
      viewers: on || now ? Math.round(viewers) : 0
    });
  }
  return points;
}

const live = new WeakSet<Page>();
const point = (at: string, value: number) => ({ at, avg: value, min: value, max: value, last: value, count: 1 });

/** Serves the channels' week. */
async function serveWeek(page: Page) {
  const { world } = await serveShows(page);
  world.serve('POST /subjects/metrics/query', ({ subjectIds, from, to, step }: Json) => {
    const points = week(Date.parse(from), Date.parse(to), step * 1000, live.has(page));
    const series = (name: string, values: Json[]) =>
      subjectIds
        .filter((id: string) => id === `channel:${TWITCH}`)
        .map((subjectId: string) => ({
          subjectId,
          name,
          reporterId: '019e47f0-2206-7e88-aab6-ca080c1e2e22',
          unit: null,
          dimensions: {},
          points: values
        }));
    return {
      step,
      series: [
        ...series(
          'channel.live',
          points.map(({ at, on }) => point(at, on))
        ),
        ...series(
          'channel.viewers',
          points.map(({ at, viewers }) => point(at, viewers))
        )
      ]
    };
  });
}

const ROW = 'main ul > li > a[aria-label*="on Twitch"]';
/** A film of one channel's week. */
const channel = (covers: string[], start: [number, number], play: Film['play'], ...gone: string[]): Film => ({
  app: 'studio',
  covers,
  viewport: { width: 820, height: 460 },
  start,
  staging: {
    ...ISOLATED,
    sheetAll: true,
    parts: [...ISOLATED.parts, { at: `main:has([data-slot="page-tabs-bar"]) ${TITLE.slice(5)}` }]
  },
  open: async page => {
    await serveWeek(page);
    await openStudio(page, '', ROW);
    await isolate(page, ROW, { gone });
  },
  play
});

/** Opens the rest of the lineup. */
async function openOthers(stage: Stage) {
  await stage.hold(0.3);
  await stage.click(OTHERS, { across: 0.7, down: 0.65, seconds: 0.6 });
  await stage.hold(0.7);
}

export const area: Area = {
  films: {
    'new-menu': {
      covers: ['overview-new-menu', 'ui-dropdown-menu', 'ui-menu-item-highlight'],
      app: 'studio',
      viewport: { width: 1440, height: 900 },
      start: [1010, 420],
      staging: {
        parts: [{ at: '[data-film="trigger"]' }, { at: '[data-slot="dropdown-menu-content"]' }],
        nudge: [12, 5]
      },
      open: async page => {
        await openStudio(page, '', '[data-slot="dropdown-menu-trigger"]:has-text("New")');
        await page
          .locator('[data-slot="dropdown-menu-trigger"]:has-text("New")')
          .first()
          .evaluate(element => (element.dataset.film = 'trigger'));
      },
      play: async stage => {
        const trigger = '[data-film="trigger"]';
        const item = (name: string) => `[data-slot="dropdown-menu-item"]:has-text("${name}")`;
        stage.aim([1277, 88], 4.2);
        stage.aim([1213, 250], 2.45, 0.7);
        await stage.hold(0.3);
        await stage.move(await stage.at(trigger), 0.7);
        await stage.hold(0.2);
        await stage.press();
        await stage.hold(0.65);
        await stage.move(await stage.at(item('Camera'), 0.6), 0.35);
        await stage.move(await stage.at(item('Gateway'), 0.55), 0.9);
        await stage.move(await stage.at(item('Show'), 0.5), 0.5);
        await stage.hold(0.3);
        await stage.page.keyboard.press('Escape');
        await stage.hold(0.6);
      }
    },
    'overview-page-load': {
      covers: ['overview-page-load'],
      app: 'studio',
      viewport: { width: 1280, height: 900 },
      start: [560, 150],
      staging: {
        parts: [
          { at: 'main h1' },
          { at: 'main header:has(h1) > :last-child' },
          { at: 'main [data-slot="spinner"]' },
          { at: 'main section:not(section section)' }
        ],
        sheet: 16,
        noPointer: true
      },
      open: async page => {
        await serveWeek(page);
        const world = World.of(page);
        const topology = await World.read('/topology', 2);
        // One broadcast is enough to see each thing come in.
        world.serve('/topology', () => ({ ...topology, outputs: topology.outputs.slice(0, 1) }));
        world.wait('', '/topology');
        await openArriving(page, `/organisations/${ORGANISATION}`, 'main header:has(h1)');
      },
      play: async stage => {
        await stage.hold(1.4);
        await answer(stage.page);
        await stage.hold(3.6);
      }
    },
    'overview-go-live': {
      covers: ['overview-go-live'],
      app: 'studio',
      viewport: { width: 860, height: 330 },
      start: [350, 165],
      staging: { parts: [{ at: 'main h1' }, { at: marked('kept') }], sheet: 18, nudge: [6, 6] },
      open: async page => {
        await serveShows(page);
        await openStudio(page, '', 'main header:has(h1) a:has-text("Go live")');
        await page.addStyleTag({ content: 'main header:has(h1) { max-width: 430px }' });
        await mark(page, 'main header:has(h1) a:has-text("Go live")', 'kept');
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(marked('kept'), { ...press, seconds: 0.7 });
        await stage.hold(1.5);
      }
    },
    'overview-new-twitch': {
      covers: ['overview-new-twitch'],
      app: 'studio',
      viewport: SMALL,
      start: [560, 125],
      staging: { parts: [{ at: marked('kept') }, { at: MENU, as: 'over' }], sheet: 18, nudge: [6, 6] },
      open: async page => {
        const { world } = await serveShows(page);
        // Answered only once the film has ended: the browser then leaves for Twitch's own page.
        world.on('POST', /^\/channels\/twitch\/authorize$/u, () => ({ url: 'about:blank' }));
        await openStudio(page, '', '[data-slot="dropdown-menu-trigger"]:has-text("New")');
        await mark(page, '[data-slot="dropdown-menu-trigger"]:has-text("New")', 'kept');
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(marked('kept'), { ...press, seconds: 0.6 });
        await stage.hold(0.7);
        await stage.click(`${MENU} [role="menuitem"]:has-text("Twitch channel")`, {
          across: 0.6,
          down: 0.65,
          seconds: 0.6
        });
        await stage.hold(1.6);
      }
    },
    'overview-broadcast-show': link('Show', `/shows/${SHOW}`, 'h2:text-is("Going out through")'),
    'overview-broadcast-output': link('Output', `/outputs/${OUTPUT}`, 'h2:text-is("Going out")'),
    'overview-broadcast-loading': {
      covers: ['overview-broadcast-loading', 'ui-skeleton'],
      app: 'studio',
      viewport: WIDE,
      start: [888, 330],
      staging: { ...ISOLATED, noPointer: true },
      open: async page => {
        const { world } = await serveShows(page);
        world.wait(`/shows/${SHOW}`);
        await openStudio(page, '', '[data-slot="skeleton"]:visible');
        // The card, as what loads in it is another thing once it has.
        await isolate(page, CARD, { gone: [`${marked('kept')} > :first-child`], below: 40 });
      },
      play: async stage => {
        await stage.hold(2.6);
        await answer(stage.page);
        await stage.hold(1.5);
      }
    },
    'overview-broadcast-layout': card(['overview-broadcast-layout'], async stage => {
      await stage.hold(0.4);
      await stage.click(`${marked('kept')} [aria-label="Layout"]`, { across: 0.7, down: 0.7, seconds: 0.7 });
      await stage.hold(0.6);
      await stage.click('[role="option"]:has-text("2 cam")', { across: 0.6, down: 0.65, seconds: 0.5 });
      await takes(stage, 0.3);
      await stage.hold(1.6);
    }),
    'overview-other-sources-open': card(
      ['overview-other-sources-open'],
      async stage => {
        await openOthers(stage);
        await stage.hold(1.1);
        await stage.click(OTHERS, { across: 0.7, down: 0.65, seconds: 0.2 });
        await stage.hold(0.9);
      },
      { below: 150 }
    ),
    'overview-source-drag-to-slot': card(
      ['overview-source-drag-to-slot'],
      async stage => {
        await openOthers(stage);
        await stage.move(await stage.at(handle('Capybara east'), 0.55, 0.6), 0.5);
        await stage.hold(0.2);
        await stage.grab();
        await stage.hold(0.15);
        await stage.move(await stage.at(slot(3), 0.5, 0.55), 0.6);
        await stage.move(await stage.at(slot(2), 0.5, 0.55), 0.6);
        await stage.hold(0.4);
        await stage.up();
        await takes(stage, 0.3);
        await stage.hold(1.5);
      },
      { below: 150 }
    ),
    'overview-slot-hold': card(
      ['overview-slot-hold-opens-sources'],
      async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(slot(1), 0.55, 0.55), 0.6);
        await stage.hold(0.2);
        await stage.grab();
        await stage.hold(0.15);
        await stage.move(await stage.at(slot(3), 0.6, 0.7), 0.4);
        await stage.hold(0.8);
        await stage.move(await stage.at('.lineup-zone', 0.5, 0.55), 0.7);
        await stage.hold(0.5);
        await stage.up();
        await takes(stage, 0.3);
        await stage.hold(1.5);
      },
      { below: 210 }
    ),
    'overview-source-select': card(
      ['overview-source-select-slot'],
      async stage => {
        await openOthers(stage);
        const chosen = await stage.page.locator(slot(2)).getAttribute('data-drop-stream');
        await choose(stage, '[aria-label^="The slot Capybara east"]', chosen!, 0.5);
        await takes(stage, 0.3);
        await stage.hold(1.6);
      },
      { below: 150 }
    ),
    'overview-week-scrub': channel(
      ['overview-channel-week-scrub'],
      [430, 330],
      async stage => {
        const across = (part: number) => stage.at(`${marked('kept')} .touch-pan-y`, part, 0.6);
        await stage.hold(0.4);
        await stage.move(await across(0.058), 0.6);
        await stage.move(await across(0.344), 1.1);
        await stage.hold(0.4);
        await stage.move(await across(0.772), 1.5);
        await stage.hold(0.6);
        await stage.move([600, 330], 0.5);
        await stage.hold(0.5);
      },
      `${ROW} dl { } ${ROW} { grid-template-columns: 10rem minmax(0, 1fr) !important } ${ROW} dl`
    ),
    'overview-week-row': channel(['overview-channel-week-row'], [470, 330], async stage => {
      await stage.hold(0.4);
      await stage.click(marked('kept'), { across: 0.22, down: 0.7, seconds: 0.7 });
      await stage.hold(1.5);
    }),
    'overview-week-live': {
      ...channel(['overview-channel-week-live'], [470, 330], async stage => {
        await stage.hold(1.2);
        live.add(stage.page);
        await reread(stage.page, 'channels', ORGANISATION, 'week');
        await stage.hold(1.8);
      })
    }
  }
};
