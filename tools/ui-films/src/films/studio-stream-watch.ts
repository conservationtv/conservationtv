import type { Page } from 'playwright';
import type { Area } from '../film.ts';
import type { Stage } from '../stage.ts';
import { heard, setCamera } from '../cameras.ts';
import { onStream, press, streamsOf, STREAM } from '../stream-films.ts';
import { BADGER, PUSHED, Streams } from '../streams.ts';
import { openStudio, ORGANISATION } from '../studio.ts';
import { answer, World } from '../studio-world.ts';
import { mark, marked, PAGE, readAhead, TITLE, TOOLTIP } from '../studio-parts.ts';

// A stream's page as it is watched: its live picture, how it is doing, its traffic, and where it is published to and
// read from.

const { TABS, PANEL, FACTS, DELIVERY, TRAFFIC, DELETE, DIAGRAM, GROUPS, ROW, HEAD, BUT } = STREAM;
const NAME = 'Badger overhead';
const PLAYER = `${PAGE} div:has(> [data-slot="context-menu-trigger"])`;
const SPINNER = '[data-slot="spinner"]';
const PICTURE = '[data-film-picture]';
const SMALL = { width: 760, height: 640 };
const MENU = '[data-slot="context-menu-content"]';
const over = (at: string) => ({ at, as: 'over' as const });

/** The picture alone, playing, with nothing of the page around it. */
const WATCHING = {
  query: '?watch=true',
  ready: 'canvas',
  width: 480,
  viewport: SMALL,
  gone: [...HEAD, TABS, PANEL, `${PLAYER} > p`]
};

/** Presses the picture with the other button, which opens its menu there. */
async function openMenu(stage: Stage, across: number, down: number) {
  const [x, y] = await stage.at(PICTURE, across, down);
  await stage.move([x, y], 0.6);
  await stage.hold(0.15);
  await stage.page.mouse.click(x, y, { button: 'right' });
  await stage.hold(0.8);
}

/** How the hilltop's gateway and what is sent on from it are doing, said to the page as its controller does. */
async function judge(stage: Stage, gateway: string, online: string, reasons: string[] = []) {
  const { site } = streamsOf(stage);
  site.judge('exposure:019e7c38-494c-70d6-9877-b1ae8f5d2598', gateway, reasons);
  site.judge('exposure:019e7c90-a69a-71b4-bea3-179f708fc248', online);
  site.tell();
  // The page lets a flurry of them settle before it reads again.
  await stage.hold(0.35);
  await World.of(stage.page).quiet();
  await stage.hold(1.4);
}

const pushed = {
  stream: PUSHED,
  query: '?tab=connect',
  ready: ROW,
  width: 440,
  viewport: SMALL,
  gone: [
    ...HEAD,
    TABS,
    `${PANEL} > section > :has(h2)`,
    `${PANEL} > section > [data-slot="item-group"] > :not(:first-child)`,
    `${PANEL} > section > [data-slot="item-group"] > * > :first-child`,
    `${PANEL} button + p`
  ]
};
const SERVER = `${PANEL} > section > [data-slot="item-group"] > :first-child > :last-child`;
/** Without the line over them, which divides them from the delivery they are of. */
const unruled = (page: Page) =>
  page.addStyleTag({ content: `${SERVER} { border: 0 !important }` }).then(() => undefined);
/** The details to publish with, once asked for. */
const shown = async (page: Page) => {
  await unruled(page);
  await page.locator(`${PANEL} button:text-is("Show connection details")`).first().click();
  await page.locator(`${SERVER} :is(code, p)`).first().waitFor();
  await page.mouse.move(5, 5);
  await page.waitForTimeout(300);
};

const outputs = (label: string, hidden = '') => ({
  query: '?tab=outputs',
  ready: 'text=RTSPS',
  width: 480,
  viewport: { width: 1000, height: 640 },
  gone: [...HEAD, TABS, ...(hidden ? [hidden] : [])],
  parts: [marked('row')],
  arrange: async (page: Page) => {
    await mark(page, `${PANEL} ul > li:has(span:text-is("${label}"))`, 'row');
    await page.addStyleTag({
      content: `${PANEL} > div > section:not(:has(${marked('row')})), ${PANEL} li:not(${marked('row')}),
        ${PANEL} > div > section > :has(h2), ${PANEL} div:has(> [data-slot="item-content"]):not([data-slot="item"]) { display: none !important }
        ${PANEL} [data-slot="item"] { border-color: transparent !important } ${PANEL} ul { padding: 0 !important } ${PANEL} li { border: 0 !important }
        ${TOOLTIP} { max-width: 300px }`
    });
    await page.waitForTimeout(200);
  }
});

/**
 * Runs in the page: what the link opens is another tab, with the gateway's own player filling it, which a film of this
 * page can't follow. A stand-in for that tab opens beside the page instead, with the picture the player would have.
 */
function standInTab() {
  document.querySelector('[data-film="row"] a')!.addEventListener('click', event => {
    event.preventDefault();
    const tab = document.createElement('div');
    tab.dataset.film = 'tab';
    tab.style.cssText =
      'position:fixed;left:112px;top:110px;width:400px;border-radius:10px;overflow:hidden;background:#000;color:#fff;font:500 12px/30px var(--font-mono)';
    const bar = document.createElement('div');
    bar.style.cssText = 'padding:0 12px';
    bar.textContent = 'Badger overhead';
    const canvas = document.createElement('canvas');
    canvas.className = 'aspect-video';
    canvas.style.cssText = 'display:block;width:400px';
    const picture = document.createElement('div');
    picture.append(canvas);
    tab.append(bar, picture);
    document.body.append(tab);
  });
}

export const area: Area = {
  films: {
    'stream-open': {
      app: 'studio',
      covers: ['stream-page-load'],
      viewport: SMALL,
      start: [420, 220],
      staging: {
        parts: [{ at: 'article h3, article h2, [data-film="card"]' }, { at: TITLE }, { at: TABS }, { at: SPINNER }]
      },
      open: async page => {
        const streams = await Streams.over(page);
        streams.addPushed();
        streams.world.wait('/plan');
        await openStudio(page, '/cameras', 'text=Published streams');
        // For the page's code, and only as far as its spinner: what it waits for is still to come.
        await readAhead(page, `/organisations/${ORGANISATION}/streams/${BADGER}`, SPINNER, 'text=Published streams');
        await mark(page, 'article:has(a:text-is("Hide feeder")) > :first-child', 'card');
        await page.addStyleTag({
          content: `${PAGE} { max-width: 480px !important; margin-left: 0 !important; padding: 12px !important }
            ${PAGE} > a, ${PAGE}:has(article) > header, article:not(:has([data-film="card"])), article > :nth-child(n + 2),
            ${PAGE} > section > :first-child, ${PAGE} [data-slot="tabs-content"], ${PAGE} header button { display: none !important }`
        });
        await page.waitForTimeout(300);
      },
      play: async stage => {
        await stage.hold(0.6);
        await stage.click('a:text-is("Hide feeder")', { across: 0.7, down: 0.75, seconds: 0.7 });
        await stage.hold(0.9);
        await answer(stage.page);
        await stage.hold(1.9);
      }
    },
    'stream-tabs': onStream({
      covers: ['stream-tabs', 'ui-tabs'],
      width: 480,
      viewport: SMALL,
      gone: [
        ...HEAD,
        DELIVERY,
        TRAFFIC,
        DELETE,
        `${PANEL} > section > :has(h2)`,
        `${PANEL} h2 + p`,
        `${PANEL} > div > :nth-child(n + 2)`,
        `${PANEL} > div > :first-child > :has(h2)`,
        `${PANEL}:is([data-ending-style], [data-hidden])`
      ],
      parts: [TABS, PANEL],
      start: [440, 260],
      play: async stage => {
        await stage.hold(0.7);
        for (const name of ['Recording', 'Connect', 'Outputs']) {
          await stage.click(`${TABS} [role="tab"]:has-text("${name}")`, { ...press, seconds: 0.5 });
          await stage.hold(1);
        }
        await stage.hold(0.5);
      }
    }),
    'stream-watch': onStream({
      covers: ['stream-watch-live'],
      width: 480,
      viewport: SMALL,
      gone: [
        ...HEAD,
        DELIVERY,
        TRAFFIC,
        DELETE,
        `${TABS} [role="tablist"]`,
        `${PLAYER} > p`,
        `${FACTS} dl > :nth-child(n + 3)`
      ],
      parts: [`${TABS} button`, PLAYER, `${FACTS} dl > div`],
      start: [300, 200],
      arrange: page => page.evaluate(() => void (globalThis.filmPictureIn = 700)),
      play: async stage => {
        await stage.hold(0.6);
        await setCamera(stage.page, NAME, { drive: { pan: 0.12, tilt: 0, zoom: 0, focus: 0 } });
        await stage.click(`${TABS} button:has-text("Watch live")`, { ...press, seconds: 0.7 });
        await stage.hold(3);
      }
    }),
    'player-picture': onStream({
      ...WATCHING,
      covers: ['player-picture-menu', 'ui-context-menu'],
      parts: [PLAYER],
      staging: { parts: [{ at: PLAYER }, over(MENU)], nudge: [4, 6] },
      start: [420, 300],
      play: async stage => {
        await stage.hold(0.6);
        for (const [size, focus] of [
          ['360p', 0.86],
          ['1080p', 0.62]
        ] as const) {
          await openMenu(stage, 0.05, 0.15);
          await stage.click(`${MENU} [role="menuitemradio"]:has-text("${size}")`, {
            across: 0.5,
            down: 0.7,
            seconds: 0.6
          });
          await stage.hold(0.35);
          await setCamera(stage.page, NAME, { focus });
          await stage.hold(0.7);
          await stage.page.keyboard.press('Escape');
          await stage.hold(0.9);
        }
      }
    }),
    'player-failover': onStream({
      ...WATCHING,
      covers: ['player-failover'],
      parts: [PLAYER],
      staging: { parts: [{ at: PLAYER }], noPointer: true },
      play: async stage => {
        const drive = { pan: 0.3, tilt: 0, zoom: 0, focus: 0 };
        await setCamera(stage.page, NAME, { drive });
        await stage.hold(1.6);
        // The last frame stays for as long as the change takes, and the camera has gone on meanwhile.
        await setCamera(stage.page, NAME, { drive: { ...drive, pan: 0 } });
        await stage.hold(1.3);
        await setCamera(stage.page, NAME, { pan: 12 + 34 * 0.3 * 2.9, drive });
        await stage.hold(1.8);
      }
    }),
    'delivery-diagram': onStream({
      covers: ['delivery-diagram'],
      width: 468,
      viewport: SMALL,
      gone: [...HEAD, TABS, FACTS, TRAFFIC, DELETE, `${DELIVERY} > :has(h2)`, GROUPS],
      parts: [DIAGRAM],
      staging: { parts: [{ at: DIAGRAM }], noPointer: true },
      play: async stage => {
        await stage.hold(1.1);
        await judge(stage, 'degraded', 'healthy', ['It drops frames']);
        await judge(stage, 'failing', 'affected', ['Nothing arrives at it']);
        await judge(stage, 'healthy', 'healthy');
      }
    }),
    'controller-follow': onStream({
      covers: ['controller-follow'],
      width: 468,
      viewport: SMALL,
      gone: [
        `${PAGE} > a`,
        `${PAGE} > header button`,
        TABS,
        FACTS,
        TRAFFIC,
        DELETE,
        `${DELIVERY} > :has(h2)`,
        `${GROUPS} > h3`,
        `${ROW} button`,
        `${ROW} [data-slot="item-content"] > :not([data-slot="item-title"])`
      ],
      parts: [],
      staging: { parts: [{ at: TITLE }, { at: DIAGRAM }, { at: GROUPS }], noPointer: true },
      play: async stage => {
        await stage.hold(1.1);
        await judge(stage, 'failing', 'affected', ['Nothing arrives at it']);
        await judge(stage, 'healthy', 'healthy');
      }
    }),
    'traffic-hover': onStream({
      covers: ['traffic-hover', 'ui-chart-hover'],
      width: 600,
      viewport: SMALL,
      gone: BUT.traffic,
      parts: [TRAFFIC],
      start: [600, 330],
      play: async stage => {
        const chart = `${TRAFFIC} [data-slot="chart"]`;
        await stage.hold(0.4);
        await stage.move(await stage.at(chart, 0.3, 0.45), 0.8);
        await stage.hold(0.6);
        await stage.move(await stage.at(chart, 0.55, 0.4), 1.6);
        await stage.hold(0.6);
        await stage.move(await stage.at(chart, 0.42, 0.5), 0.9);
        await stage.hold(1.1);
      }
    }),
    'traffic-live': onStream({
      covers: ['traffic-live'],
      width: 600,
      viewport: SMALL,
      start: [20, 620],
      gone: BUT.traffic,
      parts: [],
      staging: { parts: [{ at: TRAFFIC }], noPointer: true },
      play: async stage => {
        await stage.hold(1);
        // The window steps forward every half a minute: the film goes on from just before each time.
        for (let i = 0; i < 4; i++) {
          await stage.page.clock.runFor(29_600);
          await heard(stage.page);
          await stage.hold(0.9);
        }
      }
    }),
    'traffic-load': onStream({
      covers: ['traffic-load'],
      width: 600,
      viewport: SMALL,
      start: [20, 620],
      gone: BUT.traffic,
      parts: [],
      staging: { parts: [{ at: TRAFFIC }], noPointer: true },
      change: streams => streams.world.wait('POST /subjects/metrics/query'),
      play: async stage => {
        await stage.hold(1.3);
        await answer(stage.page);
        await stage.hold(2);
      }
    }),
    'connect-details': onStream({
      ...pushed,
      covers: ['connect-show-details'],
      // Shown once and put away again, so that they are there as soon as they are asked for.
      arrange: async page => {
        await shown(page);
        const button = `${SERVER} button:text-is("Show connection details")`;
        await readAhead(
          page,
          `/organisations/${ORGANISATION}/streams/${PUSHED}?tab=recording`,
          'text=No recorders',
          button
        );
      },
      parts: [SERVER],
      change: streams => {
        streams.key = 'made-up-4f2a-9c61';
        streams.addPushed();
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(`${SERVER} button`, { ...press, seconds: 0.7 });
        await stage.hold(2.2);
      }
    }),
    'connect-key': onStream({
      ...pushed,
      covers: ['connect-stream-key'],
      parts: [SERVER],
      change: streams => void streams.addPushed(),
      arrange: shown,
      play: async stage => {
        await stage.hold(0.6);
        await stage.click(`${SERVER} button:text-is("Make a stream key")`, { ...press, seconds: 0.7 });
        await stage.hold(0.8);
        await answer(stage.page);
        await stage.hold(2);
      }
    }),
    'connect-reveal': onStream({
      ...pushed,
      covers: ['connect-reveal-copy'],
      gone: [...pushed.gone, `${SERVER} > [data-slot="item-group"] ~ button`],
      parts: [SERVER],
      change: streams => {
        streams.key = 'made-up-4f2a-9c61';
        streams.addPushed();
      },
      arrange: shown,
      play: async stage => {
        await stage.hold(0.6);
        await stage.click(`${SERVER} button:text-is("Show")`, { ...press, seconds: 0.7 });
        await stage.hold(0.9);
        await stage.click(`${SERVER} button[aria-label="Copy stream key"]`, { ...press, seconds: 0.5 });
        await stage.hold(2.2);
      }
    }),
    'outputs-readers': onStream({
      covers: ['outputs-who-reads'],
      width: 480,
      viewport: SMALL,
      gone: [
        ...HEAD,
        `${PANEL} > section`,
        `${PANEL} > div > :nth-child(n + 2)`,
        `${PANEL} > div > :first-child > :has(h2)`
      ],
      parts: [TABS, PANEL],
      start: [430, 260],
      change: streams => {
        streams.unread['019d4e47-03b5-7abb-a1d6-fd3cb888d3d4'] = 'unreachable';
      },
      play: async stage => {
        await stage.hold(0.6);
        await stage.click(`${TABS} [role="tab"]:has-text("Outputs")`, { ...press, seconds: 0.7 });
        await stage.hold(2.4);
      }
    }),
    'outputs-copy': onStream({
      ...outputs('RTSP'),
      covers: ['outputs-copy-url'],
      play: async stage => {
        const button = await stage.at(`${marked('row')} button:has-text("Hostname")`, 0.7, 0.8);
        await stage.hold(0.4);
        await stage.move(button, 0.8);
        await stage.hold(1.3);
        await stage.press();
        // Pressing it puts its tooltip away, which says it is copied as the pointer comes back.
        await stage.hold(0.25);
        await stage.move([button[0] + 14, button[1] + 34], 0.25);
        await stage.move(button, 0.25);
        await stage.hold(2.2);
      }
    }),
    'outputs-whep': onStream({
      ...outputs('WebRTC', `${TOOLTIP}`),
      covers: ['outputs-whep-dialog'],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(`${marked('row')} button:has-text("Hostname")`, { across: 0.7, down: 0.7, seconds: 0.7 });
        await stage.hold(1);
        await stage.click('button[aria-label="Copy the endpoint"]', { across: 0.7, down: 0.7, seconds: 0.6 });
        await stage.hold(1);
        await stage.click('button[aria-label="Copy the bearer token"]', { across: 0.7, down: 0.7, seconds: 0.5 });
        await stage.hold(2);
      }
    }),
    'outputs-moq': onStream({
      ...outputs('MoQ'),
      covers: ['outputs-moq-copy'],
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at('button[aria-label="Copy the relay url"]', 0.7, 0.7), 0.7);
        await stage.hold(1);
        await stage.press();
        await stage.hold(1.1);
        await stage.move(await stage.at('button[aria-label="Copy the broadcast"]', 0.7, 0.7), 0.5);
        await stage.hold(1);
        await stage.press();
        await stage.hold(2.2);
      }
    }),
    'outputs-open': onStream({
      ...outputs('WebRTC', `${marked('row')} button`),
      covers: ['outputs-open-browser'],
      parts: [marked('row'), marked('tab')],
      start: [420, 60],
      play: async stage => {
        await stage.page.evaluate(standInTab);
        await stage.hold(0.5);
        await stage.click(`${marked('row')} a:has-text("Open in browser")`, { across: 0.7, down: 0.7, seconds: 0.7 });
        await stage.hold(2.6);
      }
    })
  }
};
