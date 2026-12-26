import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import { originOf } from '../apps.ts';
import type { Stage } from '../stage.ts';
import { loadFonts } from '../studio.ts';
import { setView, startOn, type JsonFields } from '../tauri.ts';

// The desktop agent's window once it is open: signing in, the agent at a glance, and its settings.

const AGENT: JsonFields = {
  screen: 'agent',
  name: 'Hide connector',
  status: 'running',
  detail: null,
  obs: null,
  service: false
};
const SIGNED_OUT: JsonFields = { screen: 'signedOut', environment: null, error: null };
const OBS: JsonFields = { port: 4455, password: 'otter-ferry-41' };

/** The parts of the window a film may have no use for. */
const LOGO = 'main > div.flex-col.pointer-events-none';
const NAME = 'main > div > p.truncate';
const STATUS = 'main > div:has(> p.truncate)';
const OPEN = '[data-slot="button"]:not(:only-child):first-child';
const ACTIONS = 'main > div:last-child';

const LOG_IN = '[data-slot="button"]:has-text("Log in")';
const BACKGROUND = 'button:has-text("in the background")';

/** The window opened on a view, its logo painted and its commands waiting for the film to answer them. */
const open = (view: JsonFields) => async (page: Page) => {
  await startOn(page, 'agent', view);
  await page.goto(`${originOf('agent')}/`);
  await page.locator('main svg').first().waitFor({ state: 'attached' });
  await loadFonts(page);
  await page.waitForTimeout(2500);
  await page.evaluate(() => {
    globalThis.filmInvoke = () => new Promise(resolve => (globalThis.filmAnswer = resolve));
  });
};

/** The command under way settles, the window showing another view as it does. */
async function answer({ page }: Stage, view?: JsonFields) {
  if (view) await setView(page, view);
  await page.evaluate(() => globalThis.filmAnswer?.(null));
  await page.waitForTimeout(30);
}

interface Window extends Pick<Film, 'covers' | 'play'> {
  view: JsonFields;
  start?: Film['start'];
  /** What of the window is left out besides its logo. */
  without?: string[];
}

const film = ({ covers, view, play, start = [262, 400], without = [] }: Window): Film => ({
  covers,
  app: 'agent',
  viewport: { width: 330, height: 520 },
  start,
  staging: { parts: [{ at: 'body', as: 'page' }], closest: 4.2, nudge: [15, 7], without: [LOGO, ...without] },
  open: open(view),
  play
});

export const area: Area = {
  films: {
    'agent-choose': film({
      covers: ['agent-choose-organisation'],
      view: {
        screen: 'choose',
        prompt: 'Choose an organisation',
        options: [
          { id: 'heath', name: 'Heathland Trust' },
          { id: 'fen', name: 'Fenland Bird Observatory' }
        ]
      },
      play: async stage => {
        const { page } = stage;
        // The system draws the list itself, over the window. Here the field takes the choice made in it.
        await page.locator('select').evaluate((select: HTMLSelectElement) =>
          select.addEventListener('mousedown', event => {
            event.preventDefault();
            select.focus();
          })
        );
        await stage.hold(0.4);
        await stage.click('select', { across: 0.85, down: 0.6 });
        await stage.hold(0.7);
        await page.locator('select').selectOption('fen');
        await stage.hold(0.6);
        await stage.click('[data-slot="button"]', { across: 0.8, down: 0.75 });
        await stage.hold(0.35);
        await answer(stage, { screen: 'working', text: 'Finding networks…' });
        await stage.hold(1.2);
      }
    }),
    'agent-cancel': film({
      covers: ['agent-cancel-sign-in'],
      view: { screen: 'code', code: 'K7QWP3XM', environment: null },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('[data-slot="button"]', { across: 0.8, down: 0.75 });
        await stage.hold(0.8);
        await answer(stage, SIGNED_OUT);
        await stage.hold(1.2);
      }
    }),
    'agent-sign-in-failed': film({
      covers: ['agent-sign-in-error'],
      view: { screen: 'code', code: 'K7QWP3XM', environment: null },
      play: async stage => {
        await stage.hold(0.8);
        await setView(stage.page, { ...SIGNED_OUT, error: 'The code expired before it was approved. Sign in again.' });
        await stage.hold(1.4);
        await stage.click(LOG_IN, { across: 0.8, down: 0.75 });
        await stage.hold(0.25);
        await answer(stage, { screen: 'working', text: 'Signing in…' });
        await stage.hold(1.2);
      }
    }),
    'agent-failing': film({
      covers: ['agent-status-failing'],
      view: AGENT,
      start: [262, 420],
      without: [NAME, ACTIONS],
      play: async stage => {
        await stage.hold(0.7);
        await setView(stage.page, {
          ...AGENT,
          status: 'failing',
          detail: 'Hide camera: no answer from 10.0.4.21, trying again'
        });
        await stage.hold(0.7);
        await stage.move(await stage.at('p:has-text("Failing") >> nth=-1', 0.85, 0.8), 0.6);
        await stage.hold(2.1);
        await stage.move([262, 420], 0.5);
        await stage.hold(0.8);
      }
    }),
    'agent-open-in-studio': film({
      covers: ['agent-open-in-studio'],
      view: AGENT,
      without: [STATUS, 'main > div > button ~ button'],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[data-slot="button"]:has-text("Open in the studio")', { across: 0.88, down: 0.75 });
        await stage.hold(0.2);
        await answer(stage);
        await stage.hold(1.2);
      }
    }),
    'agent-background-tooltip': film({
      covers: ['agent-background-tooltip'],
      view: AGENT,
      without: [STATUS, OPEN],
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(BACKGROUND, 0.9, 0.75), 0.6);
        await stage.hold(2.8);
        await stage.move([290, 420], 0.4);
        await stage.hold(0.8);
      }
    }),
    'agent-run-in-background': film({
      covers: ['agent-run-in-background'],
      view: AGENT,
      without: [NAME, OPEN],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(BACKGROUND, { across: 0.9, down: 0.75 });
        await stage.hold(0.9);
        await answer(stage, { ...AGENT, status: 'loading', service: true });
        await stage.move([290, 420], 0.5);
        await stage.hold(1.2);
        await setView(stage.page, { ...AGENT, service: true });
        await stage.hold(1.2);
      }
    }),
    'agent-stop-background': film({
      covers: ['agent-stop-background'],
      view: { ...AGENT, service: true },
      without: [NAME, OPEN],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(BACKGROUND, { across: 0.9, down: 0.75 });
        await stage.hold(0.9);
        await answer(stage, { ...AGENT, status: 'loading' });
        await stage.move([290, 420], 0.5);
        await stage.hold(1.2);
        await setView(stage.page, AGENT);
        await stage.hold(1.2);
      }
    }),
    'agent-obs-appears': {
      ...film({
        covers: ['agent-obs-settings-appear'],
        view: AGENT,
        play: async stage => {
          await stage.hold(1);
          await setView(stage.page, { ...AGENT, obs: OBS });
          await stage.hold(2.2);
        }
      }),
      staging: { parts: [{ at: 'body', as: 'page' }], closest: 4.2, noPointer: true, without: [LOGO, ACTIONS] }
    },
    'agent-obs-password': film({
      covers: ['agent-obs-password-reveal'],
      view: { ...AGENT, obs: OBS },
      without: ['main > div > p', 'main > div > div.pointer-events-none', ACTIONS],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Show password"]', { across: 0.6, down: 0.7 });
        await stage.hold(1.4);
        await stage.press();
        await stage.hold(1);
      }
    }),
    'agent-obs-copy': film({
      covers: ['agent-obs-copy'],
      view: { ...AGENT, obs: OBS },
      without: ['main > div > p', 'main > div > div.pointer-events-none', ACTIONS],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Copy port"]', { across: 0.6, down: 0.7 });
        await stage.hold(0.7);
        await stage.click('[aria-label="Copy password"]', { across: 0.6, down: 0.7, seconds: 0.4 });
        await stage.hold(2.2);
      }
    })
  },
  leftOut: {
    'agent-follow-appearance': 'What changes is mostly the background. Cut from a light film to its dark one.',
    'agent-menu-agent': 'The system draws the menu bar and its menus.',
    'agent-menu-environment': 'The system draws the menu bar and its menus.',
    'agent-menu-standard': 'The system draws the menu bar and its menus.',
    'agent-forget': 'The system draws the menu and the question it asks.',
    'agent-window-close-keeps-running': 'The system closes the window and draws the Dock.',
    'agent-window-drag': 'The system moves the window; nothing in it changes.',
    'agent-quit': 'The system draws the menu and closes the window.'
  }
};
