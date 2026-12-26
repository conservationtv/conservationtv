import type { Page } from 'playwright';
import { withAgent, type Logged } from '../agents.ts';
import type { Area, Film } from '../film.ts';
import { answered, isolated, press, under, until } from '../isolated.ts';
import type { Stage } from '../stage.ts';
import { ORGANISATION } from '../studio.ts';
import { agentOf, HILLTOP, HILLTOP_PI, Site } from '../studio-infrastructure.ts';
import { ALERT, choose, DIALOG, marked, retype } from '../studio-parts.ts';
import { answer, madeId, reread } from '../studio-world.ts';

const RIVERSIDE = '019deaf3-6b01-7bf6-be40-45b806643c29';
const SECOND = madeId(1);
const ROW = 'main [data-slot="item"]';
/** An agent's own page, told from the list's by its pin: its name with how it is, and what it is for. */
const AGENT = 'main header:has([aria-pressed]) > :first-child';
const HEAD = `${AGENT} > :first-child`;
const LINE = `${AGENT} > p`;

type Shown = Pick<Film, 'covers' | 'start' | 'play'> & Partial<Parameters<typeof isolated>[0]>;

/** The agents at one site, with a second standing by. */
async function agents(page: Page) {
  const site = await Site.over(page);
  site.only('networks', HILLTOP);
  site.only('agents', HILLTOP_PI);
  site.addAgent(agentOf(SECOND, 'hilltop-enclosure-pi-2'));
  return site;
}

/** A film of one section of an agent's page. */
const section = (heading: string, film: Shown, id = HILLTOP_PI) =>
  isolated({
    path: `/agents/${id}`,
    ready: AGENT,
    parts: [`${marked('section')} > :last-child`],
    ...film,
    names: { section: ['main section', heading], ...film.names },
    world: async page => {
      await withAgent(page);
      await agents(page);
      await film.world?.(page);
    },
    // What comes between it and the name isn't used.
    arrange: async page => {
      await page.addStyleTag({
        content: `main:has(header [aria-pressed]) section:not(${marked('section')}) { display: none !important }`
      });
      await film.arrange?.(page);
    }
  });

/** The second agent's pin, on the rail beside every page. */
const PIN = `a[href$="/agents/${SECOND}"]:not(main a) > span:first-child`;
async function pinned(page: Page) {
  const pin = { to: `/organisations/${ORGANISATION}/agents/${SECOND}`, label: 'hilltop-enclosure-pi-2', kind: 'agent' };
  await page.addInitScript(pin => localStorage.setItem('studio.pins', JSON.stringify([pin])), pin);
}

const LINES: Logged[] = [
  [58, 'info', 'streams', 'MediaMTX 1.15.3 is running'],
  [57, 'info', 'streams', 'Pulling from Otter holt'],
  [56, 'info', 'metrics', 'Reporting every 10 seconds'],
  [49, 'debug', 'probes', 'Otter holt answered in 14 ms'],
  [41, 'warning', 'streams', 'Otter holt sent nothing for 2 seconds'],
  [39, 'info', 'streams', 'Otter holt is back'],
  [31, 'debug', 'metrics', 'Sent 6 measurements'],
  [24, 'info', 'streams', 'A reader joined Otter holt'],
  [21, 'debug', 'metrics', 'Sent 6 measurements'],
  [18, 'error', 'probes', 'Badger sett did not answer'],
  [15, 'warning', 'probes', 'Trying Badger sett again in 5 seconds'],
  [9, 'info', 'probes', 'Badger sett answered in 22 ms'],
  [6, 'info', 'streams', 'Pulling from Badger sett'],
  [3, 'debug', 'metrics', 'Sent 12 measurements']
];
const MORE: Logged[] = [
  [0, 'info', 'streams', 'A reader joined Badger sett'],
  [0, 'debug', 'probes', 'Otter holt answered in 12 ms'],
  [0, 'info', 'streams', 'Recording Otter holt'],
  [0, 'debug', 'metrics', 'Sent 12 measurements'],
  [0, 'warning', 'machine', 'The processor is at 84%'],
  [0, 'info', 'machine', 'The processor is at 31%']
];
const logs = (page: Page, ...lines: Logged[]) => page.evaluate(lines => globalThis.filmLogs(...lines), lines);
const LOG = `${marked('section')} div.relative:has(> * > [data-slot="message-scroller"], > [data-slot="message-scroller"])`;

/** A film of an agent's log, `tall` enough for a few of its lines. */
const log = (film: Shown) =>
  section('Logs', {
    names: { link: ['main section span', /^(Connecting|Following)$/u] },
    parts: [LOG],
    viewport: { width: 700, height: 520 },
    arrange: async page => {
      await page.addStyleTag({ content: `${LOG} { height: 196px !important }` });
      await logs(page, ...LINES);
      await page.waitForTimeout(300);
    },
    ...film
  });

const hold = (page: Page, held: boolean) => page.evaluate(held => void (globalThis.filmSystemHeld = held), held);
const held = async (page: Page) => void (await page.addInitScript(() => void (globalThis.filmSystemHeld = true)));

/** Has the machine busier or quieter, as it says the next time it is asked. */
async function machine(stage: Stage, cpuUtilisation: number, load: number, memory: number) {
  await stage.page.evaluate(
    ([cpuUtilisation, load, memory]) => {
      const { runtime } = globalThis.filmSystem.machine;
      Object.assign(runtime.latest, { cpuUtilisation, load, uptimeSeconds: runtime.latest.uptimeSeconds + 60 });
      runtime.latest.memory.available = memory * 1e9;
    },
    [cpuUtilisation, load, memory] as const
  );
  await reread(stage.page, 'agent-direct');
}

const NOW = [`${marked('section')} > :last-child`];

export const area: Area = {
  films: {
    'agents-add': isolated({
      covers: ['agents-add'],
      path: '/agents',
      ready: ROW,
      world: async page => void (await Site.over(page)),
      names: { add: ['main header a', 'Add agent'] },
      parts: [marked('add'), HEAD, LINE].map(under),
      tall: true,
      viewport: { width: 560, height: 460 },
      start: [330, 220],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(marked('add'), { ...press, seconds: 0.7 });
        await stage.hold(0.6);
        await stage.click(`${DIALOG} input[name="name"]`, { across: 0.8, down: 0.7, seconds: 0.4 });
        await stage.type('riverside-pi-2', 0.05);
        await stage.hold(0.2);
        // The list it opens is the system's own, which no page can show: the choice made in it is seen.
        await choose(stage, `${DIALOG} select`, RIVERSIDE, 0.4);
        await stage.hold(0.4);
        await retype(stage, `${DIALOG} input[name="priority"]`, '5', 0.06);
        await stage.hold(0.3);
        await answered(stage, `${DIALOG} button[type="submit"]`, { held: 0.2 });
        await until(stage, AGENT);
        await stage.hold(1.5);
      }
    }),
    'agents-open': isolated({
      covers: ['agents-open'],
      path: '/agents',
      ready: ROW,
      world: async page => {
        const site = await Site.over(page);
        site.addAgent(agentOf(SECOND, 'hilltop-enclosure-pi-2'));
      },
      names: {
        listed: [ROW, 'Priority'],
        site: ['main section h2', /^(Hilltop Enclosure|Riverside)$/u]
      },
      parts: [marked('site'), marked('listed'), HEAD, LINE],
      viewport: { width: 520, height: 520 },
      start: [300, 60],
      play: async stage => {
        await stage.hold(0.6);
        await stage.move(await stage.at(ROW, 0.62, 0.7), 0.6);
        await stage.hold(0.3);
        await stage.click(`main section:last-of-type ${marked('listed')}`, { across: 0.62, down: 0.7, seconds: 0.7 });
        await stage.page.waitForTimeout(400);
        await until(stage, AGENT);
        await stage.hold(1.5);
      }
    }),
    'agent-live-facts': section('Right now', {
      covers: ['agent-live-facts'],
      parts: NOW,
      viewport: { width: 640, height: 560 },
      start: [430, 420],
      world: held,
      play: async stage => {
        await stage.hold(1.2);
        await hold(stage.page, false);
        await until(stage, `${marked('section')} dl`);
        await stage.hold(1.4);
        await machine(stage, 41, 1.62, 4.7);
        await stage.hold(1.2);
        await machine(stage, 34, 1.38, 4.9);
        await stage.hold(1.3);
      }
    }),
    'agent-unreachable': section('Right now', {
      covers: ['agent-unreachable'],
      parts: NOW,
      viewport: { width: 640, height: 560 },
      start: [430, 420],
      play: async stage => {
        await stage.hold(1);
        await stage.page.evaluate(
          () => void (globalThis.filmAgentGone = 'The agent didn’t answer. It may be off or offline.')
        );
        await reread(stage.page, 'agent-direct');
        await until(stage, `${marked('section')} [data-slot="alert"]`);
        await stage.hold(2);
        await stage.page.evaluate(() => void (globalThis.filmAgentGone = undefined));
        await reread(stage.page, 'agent-direct');
        await until(stage, `${marked('section')} dl`);
        await stage.hold(1.4);
      }
    }),
    'agent-logs-follow': log({
      covers: ['agent-logs-follow'],
      parts: [marked('link'), LOG],
      start: [560, 330],
      world: held,
      arrange: async page => {
        await page.addStyleTag({ content: `${LOG} { height: 196px !important }` });
        await logs(page, ...LINES.slice(0, 5));
      },
      play: async stage => {
        await stage.hold(1);
        await hold(stage.page, false);
        await until(stage, `${marked('link')}:has-text("Following")`);
        await stage.hold(0.6);
        for (const line of [...LINES.slice(5, 9), ...MORE]) {
          await logs(stage.page, [0, line[1], line[2], line[3]]);
          await stage.hold(0.4);
        }
        await stage.hold(1);
      }
    }),
    'agent-logs-scroll-back': log({
      covers: ['agent-logs-scroll-back'],
      start: [430, 300],
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at(LOG, 0.7, 0.6), 0.5);
        await stage.scroll(-150, 0.9);
        await stage.hold(0.6);
        // What comes meanwhile stays out of sight.
        await logs(stage.page, ...MORE.slice(0, 3));
        await stage.hold(0.6);
        await stage.click(`${LOG} [data-slot="message-scroller-button"]`, { across: 0.7, down: 0.75, seconds: 0.6 });
        await stage.hold(1.6);
      }
    }),
    'agent-logs-filter': log({
      covers: ['agent-logs-filter'],
      parts: [`${marked('section')} [data-slot="toggle-group"]`, LOG],
      start: [420, 200],
      play: async stage => {
        const only = `${marked('section')} [data-slot="toggle-group-item"]:last-child`;
        await stage.hold(0.8);
        await stage.click(only, { across: 0.9, down: 0.8, seconds: 0.7 });
        await stage.hold(1.8);
      }
    }),
    'agent-reveal-environment': section('Run it', {
      covers: ['agent-reveal-environment'],
      viewport: { width: 760, height: 520 },
      start: [380, 160],
      world: async page => {
        const site = await agents(page);
        const path = `/devices/${HILLTOP_PI}/key-pair`;
        // Thirty-two bytes of nothing in particular.
        const privateKey = Buffer.from(Array.from({ length: 32 }, (_, n) => (n * 73 + 41) % 256)).toString('base64url');
        site.world.serve(path, () => ({ privateKey, publicKey: 'made-up' }));
        site.world.wait(path);
        // The address it prints is the scenarios' own, on this machine.
        await page.addInitScript(() => {
          new MutationObserver(() => {
            for (const { firstChild } of document.querySelectorAll('pre')) {
              if (!(firstChild instanceof Text)) continue;
              const said = firstChild.data.replace(/STUDIO_API_URL=.*/u, 'STUDIO_API_URL=https://studio.example.org');
              if (said !== firstChild.data) firstChild.data = said;
            }
          }).observe(document, { subtree: true, childList: true });
        });
      },
      play: async stage => {
        const button = `${marked('section')} > :last-child button`;
        await stage.hold(0.4);
        await answered(stage, button, { held: 0.3 });
        await stage.move([300, 215], 0.6);
        await stage.hold(1.3);
        await stage.click(`${button}:text-is("Hide")`, { across: 0.92, down: 0.85, seconds: 0.7 });
        await stage.hold(1.1);
      }
    }),
    'agent-edit': section('Manage', {
      covers: ['agent-edit'],
      names: { pressed: ['main section button', /^Edit$/u] },
      parts: [`${HEAD} h1`, marked('pressed')],
      viewport: { width: 560, height: 560 },
      start: [330, 200],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(marked('pressed'), { ...press, seconds: 0.7 });
        await stage.hold(0.6);
        await retype(stage, `${DIALOG} input[name="name"]`, 'hilltop-hide-pi', 0.05);
        await stage.hold(0.2);
        await retype(stage, `${DIALOG} input[name="priority"]`, '10', 0.08);
        await stage.hold(0.3);
        await answered(stage, `${DIALOG} button[type="submit"]`, { spins: 0.5, held: 0 });
        // Its name is saved first, and then its priority.
        await stage.hold(0.1);
        await answer(stage.page);
        await stage.hold(1.5);
      }
    }),
    'agent-make-active': section(
      'Manage',
      {
        covers: ['agent-make-active'],
        names: { pressed: ['main section button', 'Make active'] },
        parts: [HEAD, LINE, marked('pressed')],
        viewport: { width: 560, height: 460 },
        start: [330, 200],
        play: async stage => {
          await stage.hold(0.6);
          await answered(stage, marked('pressed'), { spins: 0.8, held: 1.6 });
        }
      },
      SECOND
    ),
    'agent-remove': section(
      'Manage',
      {
        covers: ['agent-remove'],
        names: { pressed: ['main section button', 'Remove agent'], listed: [ROW, 'Priority'] },
        parts: [HEAD, marked('pressed'), PIN, marked('listed')],
        viewport: { width: 800, height: 560 },
        start: [400, 220],
        world: pinned,
        play: async stage => {
          await stage.hold(0.5);
          await stage.click(marked('pressed'), { ...press, seconds: 0.7 });
          await stage.hold(0.7);
          await answered(stage, `${ALERT} button:text-is("Remove")`, { held: 0.3 });
          await until(stage, marked('listed'));
          await stage.hold(1.5);
        }
      },
      SECOND
    ),
    // Pinned here, and removed by someone else since.
    'agent-not-found': isolated({
      covers: ['agent-not-found'],
      path: `/agents/${HILLTOP_PI}`,
      ready: HEAD,
      world: async page => {
        (await agents(page)).only('agents', HILLTOP_PI);
        await pinned(page);
      },
      names: { back: ['main a', /^Agents$/u] },
      parts: [
        PIN,
        `main:has([data-slot="empty-title"]) ${marked('back')}`,
        'main [data-slot="empty"]:has([data-slot="empty-icon"])'
      ],
      top: null,
      viewport: { width: 800, height: 460 },
      start: [200, 200],
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(PIN, { ...press, seconds: 0.7 });
        await stage.page.waitForTimeout(400);
        await until(stage, 'main [data-slot="empty-title"]:has-text("Agent not found")');
        await stage.hold(1.8);
      }
    })
  }
};
