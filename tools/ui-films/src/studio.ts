import { readFileSync } from 'node:fs';
import type { Frame, Page } from 'playwright';
import { keepName } from './answers.ts';
import { originOf } from './apps.ts';
import { NOW, type Point } from './stage.ts';

// The studio, opened on the scenarios' typical world.

export const ORGANISATION = '0199142a-032a-77d3-b16d-6eaedbde6aad';
export const SHOW = '019b4ed0-4883-76ce-b8d7-d00365a38000';

/** Every permission the studio's contract names. */
const PERMISSIONS = [
  ...readFileSync(
    new URL('../../../apps/studio/sdk/src/versions/organisations.access.get-v2/zod.gen.ts', import.meta.url),
    'utf8'
  )
    .split('permissions: z.array(z.enum([')[1]
    .split(']')[0]
    .matchAll(/'([^']+)'/gu)
].map(match => match[1]);

/** Loads every font the page may come to use, so none arrives in the middle of a film. */
export const loadFonts = (page: Page | Frame) =>
  page.evaluate(async () => {
    await Promise.all([...document.fonts].map(face => face.load().catch(() => undefined)));
  });

/** Which device runs an output. */
interface Runner {
  deviceId: string;
  standbyDeviceId?: string | null;
}

interface Output {
  device: Runner | null;
}

interface Outputs {
  outputs: Output[];
}

/** Answers what the mock API doesn't yet. A film's own answers, by `page.route`, go before these. */
export async function answerStudio(page: Page) {
  // The films are all seen as an administrator, who may do anything, of an organisation that has finished getting
  // started and has its shows' default frames.
  const answers: [RegExp, unknown][] = [
    [/\/organisations\/[^/]+\/access$/u, { permissions: PERMISSIONS, changesAt: null }],
    [/\/organisations\/[^/]+\/setup$/u, { step: null }],
    [/\/organisations\/[^/]+\/controller$/u, { agents: [], decisions: [] }],
    [/\/shows\/[^/]+\/frames$/u, { frames: [2, 3, 4, 5, 6].map(slots => ({ slots, frame: 'default', url: null })) }]
  ];
  for (const [url, json] of answers) await page.context().route(url, route => route.fulfill({ json }));
  // The outputs in the version before each had a standby.
  await page.context().route(/\/organisations\/[^/]+\/outputs$/u, async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch({ headers: { ...route.request().headers(), 'operation-version': '2' } });
    // SAFETY: the operation's own answer, which the world checks against its contract.
    const { outputs } = (await response.json()) as Outputs;
    for (const { device } of outputs) if (device) device.standbyDeviceId = null;
    return route.fulfill({ response, json: { outputs } });
  });
  await page.context().addCookies([{ name: 'scenario', value: 'typical', url: originOf('studio') }]);
}

/** A page of the studio, in its organisation, on the typical world, once it has stopped arriving. */
export const openStudio = (page: Page, path: string, ready: string) =>
  openSite(page, `/organisations/${ORGANISATION}${path}`, ready);

/** Any page of the studio's site by its whole path, likewise: the public ones, and the account's. */
export async function openSite(page: Page, path: string, ready: string) {
  await answerStudio(page);
  await page.goto(`${originOf('studio')}${path}`);
  await page.locator(ready).first().waitFor();
  await loadFonts(page);
  // What draws itself in as the page opens is a film of its own.
  await page.waitForTimeout(3500);
}

/** The same, stopped as `ready` first appears, for a film of how the page arrives. */
export async function openArriving(page: Page, path: string, ready: string) {
  await answerStudio(page);
  // Animations the browser runs by itself are held from the start, for the stage to move on.
  await page.addInitScript(() => {
    const held = new WeakSet<Animation>();
    Object.assign(globalThis, { filmHeld: held });
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      animation.pause();
      animation.currentTime = 0;
      // Motion then says when it began, which would set it going again.
      Object.defineProperty(animation, 'startTime', { get: () => null, set: () => undefined, configurable: true });
      held.add(animation);
      return animation;
    };
  });
  await page.clock.pauseAt(new Date(NOW.getTime() + 1000));
  await page.goto(`${originOf('studio')}${path}`, { waitUntil: 'commit' });
  // The page's clock is stopped, so what it schedules for next is let through a little at a time.
  const found = page.locator(ready).first();
  for (let i = 0; i < 400 && !(await found.count()); i++) {
    await page.clock.runFor(1);
    await page.waitForTimeout(10);
  }
  await found.waitFor({ state: 'attached' });
  await loadFonts(page);
}

/** Where a film goes on to the organisation's overview: its heading, and the first of what is on it. */
export const OVERVIEW = '[data-film="overview"]';

/** Names them, whenever the page comes to them. */
export const nameOverview = (page: Page) =>
  keepName(
    page,
    'overview',
    '[data-slot="sidebar-wrapper"] header:has(h1), main div.gap-6 > section:nth-of-type(-n + 2)'
  );

/** Where the pointer rests on the overview, in a window 800 wide: between its rows. */
export const OVERVIEW_REST: Point = [560, 498];
