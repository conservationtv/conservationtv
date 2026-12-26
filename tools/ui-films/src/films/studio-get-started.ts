import type { Page } from 'playwright';
import { keepAddress, KEY, withAgent } from '../agents.ts';
import { originOf } from '../apps.ts';
import type { Area } from '../film.ts';
import { INTRO, ONWARDS, starting, STEP, STEPS, type SetupStep } from '../get-started.ts';
import { answered, until } from '../isolated.ts';
import { download, downloads, run, split, SPLIT } from '../platforms.ts';
import { ORGANISATION } from '../studio.ts';
import { agentOf, HILLTOP, Site } from '../studio-infrastructure.ts';
import { outputsOf, serveOutputs } from '../studio-outputs.ts';
import { marked } from '../studio-parts.ts';
import { answer, MADE, madeId, reread, tell, World } from '../studio-world.ts';

const HERE = `${originOf('studio')}/organisations/${ORGANISATION}/get-started`;
/** All a step has between what it is for and going on. */
const BETWEEN = `${STEP} > :not(:first-child):not(:last-child)`;
const SAID = `${STEP} [role="status"]`;
const CONNECTOR = madeId(1);

const sites = new WeakMap<Page, Site>();
/** One network with no agent on it yet, and an agent that answers once there is one. */
async function site(page: Page) {
  await withAgent(page);
  const own = await Site.over(page);
  own.only('networks', HILLTOP);
  own.only('agents');
  sites.set(page, own);
  return own.world;
}

const channels = async (page: Page) => {
  const own = await serveOutputs(page);
  own.channels = [];
  return own.world;
};

/** What a page of downloads says it is on, wherever the film is recorded. */
const onMac = (page: Page) =>
  page.addInitScript(() =>
    Object.defineProperty(navigator, 'userAgentData', { value: { platform: 'macOS' }, configurable: true })
  );

export const area: Area = {
  films: {
    'getstarted-step-change': starting({
      covers: ['getstarted-step-change'],
      step: 'channels',
      world: channels,
      parts: [STEPS, INTRO, ONWARDS],
      without: [BETWEEN],
      viewport: { width: 860, height: 560 },
      start: [560, 330],
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(`${ONWARDS} button`, { across: 0.8, down: 0.8, seconds: 0.7 });
        await stage.hold(0.25);
        await answer(stage.page);
        await stage.hold(1.5);
        await stage.click(`${STEPS} li:nth-child(3) button`, { across: 0.85, down: 0.75, seconds: 0.8 });
        await stage.hold(0.25);
        await answer(stage.page);
        await stage.hold(1.6);
      }
    }),
    // The list by itself, for a video to come back to as each step is done.
    'getstarted-steps': starting({
      covers: ['getstarted-step-change'],
      step: 'connector',
      world: site,
      parts: [STEPS],
      viewport: { width: 400, height: 260 },
      start: [380, 240],
      noPointer: true,
      // As narrow as beside a step, and in one place: what is above it on the page changes height with the step.
      arrange: async page => {
        const placed = 'position: fixed !important; left: 90px; top: 40px; width: 220px; z-index: 1';
        await page.addStyleTag({ content: `main nav[aria-label="Steps"] { ${placed} }` });
      },
      top: null,
      play: async stage => {
        await stage.hold(1.6);
        const steps: SetupStep[] = ['cameras', 'channels', 'layout', 'publishing'];
        for (const [done, step] of steps.entries()) {
          await tell(stage.page, ['organisations', ORGANISATION, 'setup'], { step });
          await until(stage, `${STEPS} li:nth-child(${done + 2}) .bg-muted`);
          await stage.hold(1.6);
        }
      }
    }),
    'getstarted-skip': starting({
      covers: ['getstarted-skip'],
      step: 'cameras',
      world: World.over,
      parts: [marked('skip'), STEPS, marked('overview')],
      without: ['main header:has(h1) p'],
      names: { skip: ['main header:has(h1) > :nth-child(2)', 'Skip'], overview: ['main h1', 'Simulo'] },
      start: [330, 160],
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('main header button:has-text("Skip to end")', { across: 0.8, down: 0.8, seconds: 0.7 });
        await stage.hold(0.25);
        await answer(stage.page);
        await stage.hold(1.3);
        await stage.click('main header button:has-text("Skip and")', { across: 0.9, down: 0.8, seconds: 0.7 });
        await stage.hold(0.25);
        await answer(stage.page);
        await until(stage, marked('overview'));
        await stage.hold(1.5);
      }
    }),
    'getstarted-resume': starting({
      covers: ['getstarted-resume'],
      step: 'cameras',
      world: World.over,
      path: '',
      ready: 'main a[href$="/get-started"]',
      parts: ['main a[data-slot="item"][href$="/get-started"]', STEPS],
      viewport: { width: 560, height: 520 },
      start: [430, 220],
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at('main a[data-slot="item"][href$="/get-started"]', 0.8, 0.75), 0.7);
        await stage.hold(0.5);
        await stage.press();
        await stage.page.waitForTimeout(400);
        await until(stage, STEPS);
        await stage.hold(1.6);
      }
    }),
    'getstarted-finished': starting({
      covers: ['getstarted-finished-or-not-admin'],
      step: null,
      world: World.over,
      ready: 'main [data-slot="empty"]',
      parts: ['main [data-slot="empty"]', marked('overview')],
      names: { overview: ['main h1', 'Simulo'] },
      start: [470, 300],
      play: async stage => {
        await stage.hold(1.4);
        await stage.click('main [data-slot="empty"] button', { across: 0.88, down: 0.8, seconds: 0.8 });
        await stage.page.waitForTimeout(400);
        await until(stage, marked('overview'));
        await stage.hold(1.4);
      }
    }),
    'getstarted-connector-connects': starting({
      covers: ['getstarted-connector-connects'],
      step: 'connector',
      world: site,
      parts: [STEPS, SAID, INTRO],
      without: [`${STEP} > :first-child:has(~ [role="status"])`, `${STEP} > :first-child ~ :not([role="status"])`],
      viewport: { width: 860, height: 480 },
      start: [640, 220],
      play: async stage => {
        const own = sites.get(stage.page)!;
        await stage.page.evaluate(() => void (globalThis.filmAgentGone = 'The agent didn’t answer.'));
        await stage.hold(1.4);
        own.addAgent({ ...agentOf(CONNECTOR, 'Hide laptop'), active: true });
        await reread(stage.page, 'agents');
        await until(stage, `${SAID}:has-text("registered")`);
        await stage.hold(1.4);
        await stage.page.evaluate(() => void (globalThis.filmAgentGone = undefined));
        await reread(stage.page, 'agent-direct');
        await until(stage, `${SAID}:has-text("is connected")`);
        await stage.hold(1.7);
        await answer(stage.page);
        await stage.hold(1.6);
      }
    }),
    'getstarted-downloads': starting({
      covers: ['getstarted-downloads'],
      step: 'cameras',
      world: async page => {
        await onMac(page);
        // Stays on the page, as a download does, and leaves nothing on the disk of whoever records it.
        await page.context().route(/github\.com/u, route => route.fulfill({ status: 204 }));
        const world = await World.over(page);
        world.serve('/cameras', () => ({ cameras: [] }));
        return world;
      },
      ready: 'main a[href*="Simulator-macos"]',
      names: { app: [`${STEP} h3`, 'The camera simulator'] },
      parts: [marked('app'), `${STEP} div:has(> div > a[href*="Simulator-macos"])`],
      without: [`${marked('app')} + p`],
      viewport: { width: 560, height: 480 },
      start: [330, 190],
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('main a[href*="Simulator-macos"]', { across: 0.9, down: 0.8, seconds: 0.7 });
        await stage.hold(1);
        for (const file of ['setup.exe', '.AppImage', '.deb']) {
          await stage.move(await stage.at(`main a[href$="${file}"]`, 0.8, 0.95), 0.45);
          await stage.hold(0.4);
        }
        await stage.hold(0.9);
      }
    }),
    // A connector set up on each kind of computer at once, for a reel.
    'reel-setup': starting({
      covers: ['getstarted-connector-connects'],
      step: 'connector',
      world: async page => {
        await onMac(page);
        await page.context().route(/github\.com/u, route => route.fulfill({ status: 204 }));
        return site(page);
      },
      parts: [SPLIT, SAID],
      viewport: { width: 860, height: 440 },
      start: [330, 300],
      arrange: split,
      top: null,
      play: async stage => {
        const { page } = stage;
        const own = sites.get(page)!;
        await page.evaluate(() => void (globalThis.filmAgentGone = 'The agent didn’t answer.'));
        await stage.hold(0.4);
        await stage.click(downloads('windows'), { across: 0.8, down: 0.75, seconds: 0.5 });
        await download(page, 'windows');
        await stage.hold(0.15);
        await stage.click(downloads('macos'), { across: 0.8, down: 0.75, seconds: 0.45 });
        await download(page, 'macos');
        await stage.hold(0.1);
        await run(page);
        await stage.hold(2.6);
        await page.evaluate(() => void (globalThis.filmAgentGone = undefined));
        own.addAgent({ ...agentOf(CONNECTOR, 'Hide laptop'), active: true });
        await reread(page, 'agents');
        await until(stage, `${SAID}:has-text("is connected")`);
        await stage.hold(1.2);
      }
    }),
    'getstarted-server-setup': starting({
      covers: ['getstarted-server-setup'],
      step: 'connector',
      world: async page => {
        const world = await site(page);
        const path = `/devices/${madeId(7)}/key-pair`;
        world.serve(path, () => ({ privateKey: KEY, publicKey: 'made-up' }));
        world.wait(path);
        await keepAddress(page);
        return world;
      },
      names: { server: [`${STEP} h3`, 'On a server'] },
      parts: [`div:has(> ${marked('server')})`],
      // Its key is as long as a key is.
      viewport: { width: 760, height: 620 },
      start: [330, 250],
      play: async stage => {
        const box = `div:has(> ${marked('server')})`;
        await stage.hold(0.5);
        await answered(stage, `${box} button:has-text("Set up a server")`, { held: 1.2 });
        await answered(stage, `${box} button:has-text("Show its environment")`, { held: 0.3 });
        await stage.move([620, 400], 0.6);
        await stage.hold(1.3);
        await stage.click(`${box} button:text-is("Hide")`, { across: 0.92, down: 0.85, seconds: 0.7 });
        await stage.hold(1.2);
      }
    }),
    'getstarted-connect-twitch': starting({
      covers: ['getstarted-connect-twitch'],
      step: 'channels',
      world: async page => {
        const world = await channels(page);
        // Twitch is somewhere else: the page stays where it is while the film leaves for it.
        world.on('POST', /^\/channels\/twitch\/authorize$/u, () => ({ url: `${HERE}#twitch` }));
        return world;
      },
      names: { twitch: [`${STEP} button`, 'Connect Twitch'] },
      parts: [marked('twitch'), `${STEP} [data-slot="item"]`],
      without: [`${STEP} > div:nth-child(2) > :last-child`],
      viewport: { width: 520, height: 420 },
      start: [330, 160],
      play: async stage => {
        await stage.hold(0.5);
        await answered(stage, marked('twitch'), { spins: 0.9, held: 0.3 });
        const own = outputsOf(stage.page);
        const name = 'simulosanctuary';
        own.channels = [
          { id: madeId(9), kind: 'twitch', name, externalId: '361746170', externalLogin: name, createdAt: MADE }
        ];
        await reread(stage.page, 'channels');
        await stage.hold(1.8);
      }
    }),
    'getstarted-add-destination': starting({
      covers: ['getstarted-add-destination'],
      step: 'channels',
      world: channels,
      parts: [`${STEP} form`, `${STEP} [data-slot="item"]`, `${ONWARDS} button`],
      without: [`${STEP} > div:nth-child(2) > :first-child`, `${STEP} > p`],
      viewport: { width: 520, height: 620 },
      start: [330, 330],
      play: async stage => {
        const fill = async (name: string, text: string, each: number) => {
          await stage.click(`${STEP} input[name="${name}"]`, { across: 0.8, down: 0.7, seconds: 0.4 });
          await stage.type(text, each);
          await stage.hold(0.15);
        };
        await stage.hold(0.4);
        await fill('name', 'YouTube', 0.05);
        await fill('url', 'rtmps://a.rtmp.youtube.com/live2', 0.025);
        await fill('key', 'example-key-0000', 0.03);
        await answered(stage, `${STEP} form button[type="submit"]`, { held: 1.7 });
      }
    })
  }
};
