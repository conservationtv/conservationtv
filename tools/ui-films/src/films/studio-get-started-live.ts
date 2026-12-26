import type { Page } from 'playwright';
import { answersFor, IDLE, withAgent } from '../agents.ts';
import { CAMERAS, DECK, keepCameras, onlyOnDeck, type Neighbour } from '../cameras.ts';
import type { Area } from '../film.ts';
import { INTRO, ONWARDS, starting, STEP } from '../get-started.ts';
import { answered, until } from '../isolated.ts';
import type { Stage } from '../stage.ts';
import { ORGANISATION, SHOW } from '../studio.ts';
import { SPARE, serveOutputs } from '../studio-outputs.ts';
import { choose, marked, readAhead, TOOLTIP } from '../studio-parts.ts';
import { answer } from '../studio-world.ts';

// Getting started's steps that an agent answers in: finding cameras, one coming in, and the show going out.

const FOUND = `${marked('found')} > :last-child`;
const FORM = marked('form');
const SECTIONS = {
  found: [`${STEP} section`, 'Found on your network'],
  form: [`${STEP} section`, /^(?:Add |Or connect)/u]
} satisfies Record<string, [string, string | RegExp]>;
const NAME = `${FORM} [data-slot="field"]:has(input[name="name"])`;
/** The form's rows no film of it uses. */
const REST = [
  `${FORM} > p`,
  `${FORM} [data-slot="field-separator"]`,
  `${FORM} form .grid-cols-2:has(input[type="password"])`
];

const heard = (n: number, name: string, model: string): Neighbour => ({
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

/** Has the agent answer for itself, or not yet. */
const hold = (page: Page, held: boolean) => page.evaluate(held => void (globalThis.filmSystemHeld = held), held);
const held = (page: Page) => page.addInitScript(() => void (globalThis.filmSystemHeld = true));

type Doing = Parameters<typeof globalThis.filmDoes>;
const does = (stage: Stage, ...doing: Doing) => stage.page.evaluate(doing => globalThis.filmDoes(...doing), doing);

const downloading = (
  name: 'vignette-native' | 'mediamtx',
  stage: 'downloading' | 'unpacking',
  receivedBytes: number
): NonNullable<Doing[1]> => [
  { name, version: '1.15.3', stage, receivedBytes, totalBytes: 100, startedAt: '2026-06-01T10:30:00.000Z', error: null }
];

/** Downloads something in a few seconds, and unpacks it. */
async function downloads(stage: Stage, name: 'vignette-native' | 'mediamtx', step = 7) {
  for (let percent = 4; percent < 100; percent += step) {
    await does(stage, {}, downloading(name, 'downloading', percent));
    await stage.hold(0.1);
  }
  await does(stage, {}, downloading(name, 'unpacking', 100));
  await stage.hold(0.6);
}

/** The one camera there is, just added, with an agent that has yet to say anything. */
const added = async (page: Page) => {
  const world = await keepCameras(page, { only: [CAMERAS.capybara] });
  await answersFor(page, IDLE);
  await page.addInitScript(() => void (globalThis.filmPictureIn = Infinity));
  return world;
};
const ACTIVITY = `${STEP} section`;

/** Scrolls to something as it comes: to the deck, where the form it takes the place of was. */
const inViewAsItComes = (page: Page, selector: string) =>
  page.evaluate(selector => {
    new MutationObserver((_, observer) => {
      const come = document.querySelector(selector);
      if (!come) return;
      observer.disconnect();
      const scrolled = come.closest('[data-slot="scroll-area-viewport"]')!;
      scrolled.scrollTop += come.getBoundingClientRect().top - 64;
    }).observe(document.body, { subtree: true, childList: true, attributeFilter: ['data-film'] });
  }, selector);

/** A show ready to go out, that nothing sends yet. */
const sending = async (page: Page) => {
  const own = await serveOutputs(page);
  const [output] = own.outputs;
  own.outputs = [
    {
      ...output,
      control: 'show',
      showId: SHOW,
      renderer: 'native',
      device: null,
      forwards: [],
      previews: [],
      recorders: []
    }
  ];
  await withAgent(page, IDLE);
  await held(page);
  return own.world;
};

/** Answers one write after another, as setting the output up makes them, until the agent's card has come. */
async function setUp(stage: Stage) {
  for (let tries = 0; !(await stage.page.locator(`${STEP} ul[aria-live]`).count()); tries++) {
    if (tries > 30) throw new Error('It was never set up');
    await answer(stage.page);
    await stage.hold(0.05);
  }
}

/** Goes out, from the renderer's download to its first picture. */
async function goesOut(stage: Stage) {
  await stage.hold(0.9);
  await hold(stage.page, false);
  await stage.hold(0.1);
  await downloads(stage, 'vignette-native');
  await does(stage, { obs: { state: 'starting' } }, []);
  await stage.hold(0.5);
  await does(stage, { obs: { state: 'running', streaming: 'starting' }, show: { phase: 'connecting' } });
  await stage.hold(0.7);
  await does(stage, { show: { phase: 'settled' } });
  await stage.hold(0.6);
  await does(stage, { obs: { streaming: 'streaming' } });
  // Where its picture is watched is asked for once it goes out.
  await stage.hold(0.3);
  await answer(stage.page);
}

export const area: Area = {
  films: {
    'getstarted-found-cameras': starting({
      covers: ['getstarted-found-cameras'],
      step: 'cameras',
      world: async page => {
        const world = await keepCameras(page, { only: [] });
        await answersFor(page, IDLE);
        await held(page);
        await page.addInitScript(
          neighbours => void (globalThis.filmNeighbours = neighbours),
          [heard(41, 'Otter holt', 'AXIS Q6135-LE'), heard(52, 'Barn owl box', 'AXIS P3265-LVE')]
        );
        return world;
      },
      ready: 'text=Looking for cameras',
      names: SECTIONS,
      parts: [FOUND, `${FORM} > h3`, NAME],
      without: [
        ...REST,
        `${FORM} form fieldset`,
        `${FORM} [data-slot="field"]:has(input[name="host"])`,
        `${FORM} div:has(> button[type="submit"])`
      ],
      viewport: { width: 560, height: 560 },
      start: [430, 230],
      play: async stage => {
        await stage.hold(1.2);
        await hold(stage.page, false);
        await until(stage, `${FOUND} button[aria-pressed]`);
        await stage.hold(0.8);
        await stage.click(`${FOUND} button[aria-pressed]`, { across: 0.8, down: 0.75, seconds: 0.8 });
        await stage.hold(1.8);
      }
    }),
    'getstarted-add-camera': starting({
      covers: ['getstarted-add-camera'],
      step: 'cameras',
      world: async page => {
        const world = await keepCameras(page, { only: [] });
        await answersFor(page, IDLE);
        return world;
      },
      ready: `${STEP} form`,
      names: SECTIONS,
      parts: [`${FORM} form`, DECK],
      without: [
        INTRO,
        marked('found'),
        `${FORM} > :not(form)`,
        `${FORM} [data-slot="field-separator"]`,
        '[data-slot="field-description"]'
      ],
      arrange: async page => {
        await onlyOnDeck(page, ['picture', 'name', 'stick', 'zoom'], 460);
        await inViewAsItComes(page, DECK);
      },
      viewport: { width: 560, height: 700 },
      start: [430, 330],
      play: async stage => {
        const fill = async (name: string, text: string, each: number) => {
          await stage.click(`${FORM} input[name="${name}"]`, { across: 0.8, down: 0.7, seconds: 0.4 });
          await stage.type(text, each);
          await stage.hold(0.15);
        };
        await stage.hold(0.4);
        await fill('name', 'Otter holt', 0.05);
        await stage.click(`${FORM} label[for="driver-rtsp"]`, { across: 0.8, down: 0.8, seconds: 0.5 });
        await stage.hold(0.6);
        await fill('url', 'rtsp://192.168.10.41:554/stream', 0.03);
        await fill('username', 'studio', 0.04);
        await fill('password', 'made-up-word', 0.03);
        await answered(stage, `${FORM} button[type="submit"]`, { held: 0.3 });
        await until(stage, `${DECK} [data-film-picture]`);
        await stage.hold(2);
      }
    }),
    'getstarted-camera-arrives': starting({
      covers: ['getstarted-camera-arrives'],
      step: 'cameras',
      world: added,
      ready: DECK,
      parts: [ACTIVITY, DECK],
      viewport: { width: 640, height: 700 },
      start: [480, 330],
      arrange: async page => {
        await onlyOnDeck(page, ['picture', 'name', 'stick', 'zoom'], 400);
        await page.addStyleTag({ content: `${ACTIVITY} { width: 400px }` });
      },
      play: async stage => {
        await stage.hold(0.5);
        await downloads(stage, 'mediamtx', 12);
        await does(stage, { streams: { state: 'starting' }, probes: { lastProbedAt: null } }, []);
        await stage.hold(0.8);
        await does(stage, { streams: { state: 'running' } });
        await stage.hold(0.5);
        await does(stage, { probes: { lastProbedAt: '2026-06-01T10:30:05.000Z' } });
        await stage.hold(0.3);
        await stage.page.evaluate(() => void (globalThis.filmPictureIn = 0));
        await stage.hold(1.9);
      }
    }),
    'getstarted-activity-icon-tooltip': starting({
      covers: ['getstarted-activity-icon-tooltip'],
      step: 'cameras',
      world: added,
      ready: DECK,
      parts: [`${ACTIVITY} > *`, TOOLTIP],
      without: [DECK],
      viewport: { width: 520, height: 420 },
      start: [330, 170],
      arrange: async page => {
        await page.addStyleTag({ content: `${ACTIVITY} { width: 300px; margin-left: 90px }` });
        await page.evaluate(
          ([download]) => {
            globalThis.filmDoes({ streams: { state: 'starting' }, probes: { lastProbedAt: null } }, [download]);
          },
          downloading('mediamtx', 'downloading', 40)
        );
        await page.waitForTimeout(200);
      },
      play: async stage => {
        const icon = (n: number) => `${ACTIVITY} [role="img"]:nth-child(${n})`;
        await stage.hold(0.4);
        await stage.move(await stage.at(icon(1), 0.7, 0.8), 0.7);
        await stage.hold(1.2);
        await does(stage, {}, downloading('mediamtx', 'downloading', 80));
        await stage.hold(0.9);
        await stage.move(await stage.at(icon(2), 0.7, 0.8), 0.35);
        await stage.hold(1.1);
        await does(stage, { streams: { state: 'running' } });
        await stage.hold(1.5);
      }
    }),
    'getstarted-choose-publisher': starting({
      covers: ['getstarted-choose-publisher'],
      step: 'publishing',
      world: sending,
      parts: [`${STEP} [data-slot="radio-group"]`, `${STEP} [data-slot="native-select-wrapper"]`],
      viewport: { width: 560, height: 480 },
      start: [430, 330],
      play: async stage => {
        await stage.hold(0.6);
        await stage.click(`${STEP} label[for="publisher-another"]`, { across: 0.8, down: 0.85, seconds: 0.7 });
        await stage.hold(1.1);
        await choose(stage, `${STEP} [aria-label="Connector"]`, SPARE, 0.6);
        await stage.hold(1.6);
      }
    }),
    'getstarted-start-publishing': starting({
      covers: ['getstarted-start-publishing'],
      step: 'publishing',
      world: sending,
      names: { show: ['main h1', /^(?!Get started)/u] },
      parts: [`${ONWARDS} button`, `${STEP} .bg-card`, marked('show')],
      without: [INTRO, `${STEP} [data-slot="radio-group"]`, `${STEP} > p`, `${STEP} .bg-card > p`],
      viewport: { width: 440, height: 620 },
      start: [330, 200],
      arrange: async page => {
        await readAhead(page, `/organisations/${ORGANISATION}/shows/${SHOW}`, marked('show'), `${ONWARDS} button`);
        await inViewAsItComes(page, marked('show'));
        await page.evaluate(() => void (document.body.dataset.filmCamera = 'Capybara east'));
        // How the programme does is only worth saying once there is one.
        await page.addStyleTag({
          content: `${STEP} .bg-card:not(:has(canvas)) > div:last-of-type { display: none }`
        });
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(`${ONWARDS} button`, { across: 0.85, down: 0.8, seconds: 0.7 });
        await stage.hold(0.8);
        await setUp(stage);
        await stage.move([400, 150], 0.5);
        await goesOut(stage);
        await stage.hold(2);
        await stage.click(`${ONWARDS} button`, { across: 0.8, down: 0.8, seconds: 0.8 });
        await stage.hold(0.2);
        await answer(stage.page);
        await stage.page.waitForTimeout(400);
        await until(stage, marked('show'));
        // What the pointer is over on the show's page is no part of it.
        await stage.page.addStyleTag({ content: 'main * { pointer-events: none }' });
        await stage.hold(1.4);
      }
    }),
    'agent-activity-list': starting({
      covers: ['agent-activity-list', 'ui-progress'],
      step: 'publishing',
      world: sending,
      parts: [`${STEP} ul[aria-live]`],
      without: [`${STEP} .bg-card > :not(ul)`],
      viewport: { width: 420, height: 480 },
      start: [330, 300],
      top: null,
      arrange: async page => {
        await page.locator(`${ONWARDS} button`).click();
        for (let tries = 0; tries < 8; tries++) await answer(page);
        await page.locator(`${STEP} ul[aria-live]`).waitFor();
        await page.mouse.move(5, 5);
      },
      play: async stage => {
        await goesOut(stage);
        await stage.hold(1.6);
      }
    })
  }
};
