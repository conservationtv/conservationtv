import type { Frame, Page } from 'playwright';
import { answersFor, IDLE, withAgent, type Logged } from '../agents.ts';
import { originOf } from '../apps.ts';
import { inside, openWindow, windowBeside, type Beside } from '../beside.ts';
import { refusal } from '../answers.ts';
import type { Area, Film } from '../film.ts';
import { INTRO, starting, STEP } from '../get-started.ts';
import { isolated, press, until } from '../isolated.ts';
import type { Stage } from '../stage.ts';
import { openStudio } from '../studio.ts';
import { agentOf, HILLTOP, HILLTOP_PI, Site } from '../studio-infrastructure.ts';
import { OUTPUT, serveOutputs, SPARE } from '../studio-outputs.ts';
import { DIALOG, dialogsOver, isolate, mark, marked, PAGE, without } from '../studio-parts.ts';
import { answer, madeId, reread, World } from '../studio-world.ts';
import { setView, startOn, type JsonFields } from '../tauri.ts';
import { CAMERAS } from '../cameras.ts';
import { FORM_ROWS, inDialog, narrow, NO_CHART, NOT_USED, openCameras } from './studio-cameras.ts';

// The desktop agent and the studio, each showing what is done in the other: only what takes part of either.

const NAME = 'Hide laptop';
const SIGNED_OUT: JsonFields = { screen: 'signedOut', environment: null, error: null };
const IDLING: JsonFields = { screen: 'agent', name: NAME, status: 'idle', detail: null, obs: null, service: false };

const LOGO = 'main > div.flex-col.pointer-events-none';
/** What its window shows, without its logo and the light and grain behind it. */
const SHOWN = 'main > div:not([aria-hidden], .pointer-events-none)';
const LOG_IN = inside('app', '[data-slot="button"]:has-text("Log in")');
const OPEN = '[data-slot="button"]:has-text("Open in the studio")';
/** What an agent that is up has for a film of its status alone to leave out: what its buttons do. */
const ACTIONS = 'main > div:last-child:has([data-slot="tooltip-trigger"])';

interface App {
  view: JsonFields;
  placed: Beside;
  /** What of its window is left out besides its logo. */
  gone?: string[];
}

/** A film of the studio's with the desktop agent's window beside it. */
const besideAgent = (film: Film, { view, placed, gone = [] }: App): Film => ({
  ...film,
  beside: 'agent',
  staging: { ...film.staging, parts: [...film.staging.parts, { at: SHOWN, in: 'app' }] },
  open: async page => {
    await startOn(page, 'agent', view);
    await film.open(page);
    const window = await windowBeside(page, placed);
    await openWindow(window, `${originOf('agent')}/`, 'main svg');
    await window.addStyleTag({ content: `${[LOGO, ...gone].join(', ')} { display: none !important }` });
    // Its command stays under way until the film says.
    await window.evaluate(() => {
      globalThis.filmInvoke = () => new Promise(resolve => (globalThis.filmAnswer = resolve));
    });
    await page.waitForTimeout(400);
  }
});

const appOf = (stage: Stage): Frame => stage.page.frame('app')!;

/** The agent's window shows something else, as its app has got on. */
async function shows(stage: Stage, view: JsonFields, seconds: number) {
  await setView(appOf(stage), view);
  await stage.hold(seconds);
}

/** Signs in on the agent's own window, up to where the studio hears of it. */
async function signsIn(stage: Stage) {
  const [x, y] = await stage.at(LOG_IN);
  await stage.click(LOG_IN, { across: 0.85, down: 0.78, seconds: 0.8 });
  await stage.hold(0.3);
  await shows(stage, { screen: 'code', code: 'K7QWP3XM', environment: null }, 0.4);
  // Off what comes in the button's place.
  await stage.move([x + 30, y + 62], 0.5);
  await stage.hold(0.2);
  await appOf(stage).evaluate(() => globalThis.filmAnswer?.(null));
  for (const text of ['Signing in…', 'Finding networks…', `Setting up ${NAME}…`])
    await shows(stage, { screen: 'working', text }, 0.6);
}

const sites = new WeakMap<Page, Site>();

/** The hilltop's network, and only those agents. */
async function site(page: Page, ...agents: string[]) {
  const own = await Site.over(page);
  own.only('networks', HILLTOP);
  own.only('agents', ...agents);
  sites.set(page, own);
  return own;
}

/** The outputs of pages where the second computer has yet to join, and whether it has. */
const joined = new WeakSet<Page>();

const ANOTHER = `${STEP} .rounded-xl:has(> [role="status"])`;
const SAID = `${STEP} [role="status"]`;

const OUTSIDE = 'section:has(h2:text-is("Driving it from outside"))';

const LINES: Logged[] = [
  [41, 'info', 'streams', 'MediaMTX 1.15.3 is running'],
  [24, 'info', 'streams', 'Pulling from Otter holt'],
  [9, 'info', 'probes', 'Otter holt answered in 14 ms'],
  [3, 'info', 'metrics', 'Sent 6 measurements']
];
const LOG = `${marked('logs')} div.relative:has([data-slot="message-scroller"])`;

export const area: Area = {
  films: {
    'agent-and-get-started': besideAgent(
      starting({
        covers: ['cross-get-started-connector'],
        step: 'connector',
        world: async page => {
          await withAgent(page);
          return (await site(page)).world;
        },
        parts: [SAID, INTRO],
        without: [
          'main nav[aria-label="Steps"]',
          `${STEP} > :first-child:has(~ [role="status"])`,
          `${STEP} > :first-child ~ :not([role="status"])`,
          `${INTRO} p ~ p`
        ],
        arrange: page => page.addStyleTag({ content: `${STEP} { width: 330px !important }` }).then(() => undefined),
        viewport: { width: 860, height: 420 },
        start: [640, 330],
        play: async stage => {
          await stage.page.evaluate(() => void (globalThis.filmAgentGone = 'The agent didn’t answer.'));
          await stage.hold(0.9);
          await signsIn(stage);
          sites.get(stage.page)!.addAgent({ ...agentOf(madeId(1), NAME), active: true });
          await shows(stage, { ...IDLING, status: 'loading' }, 0.3);
          await reread(stage.page, 'agents');
          await until(stage, `${SAID}:has-text("registered")`);
          await stage.hold(1.4);
          await shows(stage, IDLING, 0.4);
          await stage.page.evaluate(() => void (globalThis.filmAgentGone = undefined));
          await reread(stage.page, 'agent-direct');
          await until(stage, `${SAID}:has-text("is connected")`);
          await stage.hold(1.7);
          await answer(stage.page);
          await stage.hold(1.6);
        }
      }),
      { view: SIGNED_OUT, placed: { of: SAID, by: [310, -60], width: 210, height: 160 }, gone: [ACTIONS] }
    ),
    'agent-and-second-connector': besideAgent(
      starting({
        covers: ['cross-second-connector'],
        step: 'publishing',
        world: async page => {
          const own = await serveOutputs(page);
          const { agents } = await World.read('/agents');
          const [first] = agents;
          const second = { ...first, id: SPARE, active: false, device: { ...first.device, name: NAME } };
          own.world.serve('/agents', () => ({ agents: joined.has(page) ? [first, second] : [first] }));
          await withAgent(page, IDLE);
          return own.world;
        },
        parts: [ANOTHER, `${STEP} [data-slot="native-select-wrapper"]`],
        without: [`${STEP} [data-slot="radio-group"]`, `${ANOTHER} > :not(p)`],
        arrange: async page => {
          await page.locator(`${STEP} label[for="publisher-another"]`).dispatchEvent('click');
          await page.locator(SAID).waitFor();
          await page.addStyleTag({ content: `${STEP} { width: 320px !important }` });
        },
        viewport: { width: 860, height: 420 },
        start: [640, 330],
        play: async stage => {
          await stage.hold(0.9);
          await signsIn(stage);
          joined.add(stage.page);
          await shows(stage, { ...IDLING, status: 'loading' }, 0.4);
          await reread(stage.page, 'agents');
          await until(stage, `${STEP} [aria-label="Connector"]`);
          await stage.hold(0.8);
          await shows(stage, IDLING, 1.8);
        }
      }),
      { view: SIGNED_OUT, placed: { of: ANOTHER, by: [330, -10], width: 210, height: 160 }, gone: [ACTIONS] }
    ),
    'agent-and-its-page': besideAgent(
      isolated({
        covers: ['cross-open-agent-in-studio'],
        path: `/agents/${HILLTOP_PI}`,
        ready: 'main header:has([aria-pressed]) > :first-child',
        names: { now: ['main section', 'Right now'], logs: ['main section', 'Logs'] },
        parts: [`${marked('now')} > :last-child`, LOG],
        world: async page => {
          await withAgent(page);
          const own = await site(page, HILLTOP_PI);
          Object.assign(own.list('agents')[0].device, { name: NAME });
          await page.addInitScript(() => void (globalThis.filmSystemHeld = true));
        },
        arrange: async page => {
          await page.addStyleTag({
            content: `main:has(header [aria-pressed]) section:not(${marked('now')}, ${marked('logs')}) { display: none !important }
              ${marked('now')}, ${marked('logs')} { width: 340px !important }
              ${marked('now')} :is([role="list"], dl > :nth-child(n + 5)) { display: none !important }
              :is(${marked('now')}, ${marked('logs')}) > :not(:last-child), ${LOG} time ~ :not(:last-child) { display: none !important }
              ${LOG} { height: 110px !important }`
          });
          await page.evaluate(lines => globalThis.filmLogs(...lines), LINES);
          // Its page is there from the start, and shown once the app opens it.
          await page.evaluate(() => void (document.body.style.visibility = 'hidden'));
        },
        viewport: { width: 860, height: 520 },
        start: [690, 250],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(inside('app', OPEN), { across: 0.88, down: 0.75 });
          await stage.hold(0.3);
          await appOf(stage).evaluate(() => globalThis.filmAnswer?.(null));
          await stage.page.evaluate(() => void (document.body.style.visibility = ''));
          await stage.hold(1.3);
          await stage.page.evaluate(() => void (globalThis.filmSystemHeld = false));
          await until(stage, `${marked('now')} dl`);
          await stage.hold(2.2);
        }
      }),
      {
        view: { ...IDLING, status: 'running' },
        placed: { of: marked('now'), by: [330, 10], width: 200, height: 150 },
        gone: ['main > div > button ~ button']
      }
    ),
    'agent-gets-work': besideAgent(
      {
        covers: ['cross-agent-idle-to-running'],
        app: 'studio',
        viewport: { width: 1100, height: 620 },
        start: [560, 300],
        staging: { parts: [{ at: DIALOG }, { at: `${PAGE} article:last-of-type` }] },
        open: async page => {
          await openCameras(page, [CAMERAS.capybara]);
          await page.addStyleTag({
            content: `${narrow(300)} ${NO_CHART} ${NOT_USED} ${PAGE} > header, ${PAGE} article:not(:last-of-type) { display: none !important }
              ${DIALOG} { width: 400px !important }`
          });
          await without(page, FORM_ROWS.words, FORM_ROWS.found, FORM_ROWS.network, FORM_ROWS.credentials);
          await dialogsOver(page, PAGE);
          await page.locator('a:has-text("Add camera")').dispatchEvent('click');
          for (const [label, text] of [
            ['Name', 'Otter holt'],
            ['Web address', 'http://192.168.10.41'],
            ['Resolutions', '1920x1080, 1280x720']
          ])
            await page.locator(inDialog(label)).fill(text);
        },
        play: async stage => {
          await stage.hold(0.6);
          await stage.click(`${DIALOG} button:has-text("Add camera")`, { ...press, seconds: 0.7 });
          await stage.hold(0.8);
          await answer(stage.page);
          await stage.hold(1.1);
          await shows(stage, { ...IDLING, status: 'loading' }, 1.8);
          await shows(stage, { ...IDLING, status: 'running' }, 1.6);
        }
      },
      { view: IDLING, placed: { of: DIALOG, by: [440, 60], width: 160, height: 120 }, gone: [ACTIONS] }
    ),
    'agent-and-obs-details': besideAgent(
      {
        covers: ['cross-obs-details'],
        app: 'studio',
        viewport: { width: 900, height: 520 },
        start: [560, 420],
        staging: { parts: [{ at: `${marked('outside')} > :last-child` }] },
        open: async page => {
          const own = await serveOutputs(page);
          Object.assign(own.output, { control: 'external', showId: null });
          // Nothing is known of it until its agent has reported.
          await page.route(/\/outputs\/[^/]+\/control$/u, route =>
            joined.has(page)
              ? route.fallback()
              : route.fulfill({ status: 404, json: refusal('not_found', 'Not reported') })
          );
          await answersFor(page, IDLE);
          await openStudio(page, `/outputs/${OUTPUT}`, 'text=Not reported yet');
          await isolate(page, `${OUTSIDE} > :last-child`);
          await mark(page, OUTSIDE, 'outside');
          await page.addStyleTag({
            content: `${marked('outside')} { width: 340px !important }
              ${marked('outside')} dl > :nth-child(n + 3) { display: none !important }`
          });
        },
        play: async stage => {
          await stage.hold(0.8);
          await shows(stage, { ...IDLING, status: 'running', obs: { port: 4455, password: 'otter-ferry-41' } }, 1.4);
          joined.add(stage.page);
          await reread(stage.page, 'outputs');
          await stage.hold(1.3);
          await stage.click(inside('app', '[aria-label="Copy password"]'), { ...press, seconds: 0.8 });
          await stage.hold(1.1);
          await stage.click('[aria-label="Copy obs-websocket password"]', { ...press, seconds: 0.8 });
          await stage.hold(2);
        }
      },
      { view: IDLING, placed: { of: marked('kept'), by: [370, -60], width: 260, height: 260 }, gone: [ACTIONS] }
    )
  }
};
