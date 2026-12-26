import type { Page, WebSocketRoute } from 'playwright';
import type { Area, Film } from '../film.ts';
import { openArriving, openStudio, ORGANISATION } from '../studio.ts';
import { DIALOG, isolate, ISOLATED, OPENED, SAID, SMALL, TITLE, TOOLTIP, without } from '../studio-parts.ts';
import { OUTPUT, serveOutputs, outputsOf } from '../studio-outputs.ts';
import { armed, desk, serveShows } from '../studio-shows.ts';
import { answer } from '../studio-world.ts';
import { pinned } from './studio-pins.ts';

const press = { across: 0.8, down: 0.75 };
const SIDEBAR = '[data-slot="sidebar"]:not([data-mobile])';
const ENTRIES = `${SIDEBAR} [data-slot="sidebar-content"]`;
const RAIL = 'aside nav[aria-label="Main navigation"]';
const goTo = (name: string) => `${SIDEBAR} a:has-text("${name}")`;
const BAR = 'header:has([aria-label="Open navigation"])';
const row = (name: string) => `[data-slot="item"]:has-text("${name}")`;
const ROWS = 'main [role="list"] > a[data-slot="item"]';
const PHONE = { width: 390, height: 500 };

/** Has everything not of a page's list be narrower, for the list to be read. */
const narrow = (page: Page, width: number) =>
  page.addStyleTag({ content: `main ${'[role="list"]'}, main header:has(h1) { max-width: ${width}px }` });

/** The sockets that say something changed, by the page they are to. */
const followers = new WeakMap<Page, Set<WebSocketRoute>>();
async function followed(page: Page) {
  const own = new Set<WebSocketRoute>();
  followers.set(page, own);
  await page.routeWebSocket(/\/controller\/follow$/u, socket => void own.add(socket));
}

/** Has a page's app know who is signed in, which it waits for as it loads. */
const signIns = new WeakMap<Page, () => void>();

/** Both themes' controls of a show, for what changes all of them at once. */
const themed = (covers: string[], play: Film['play']) =>
  desk({ covers, controls: ['layers', 'sound', 'layout', 'map'], start: [430, 300], noPointer: true, play });

export const area: Area = {
  films: {
    'theme-toggle-key': themed(['theme-toggle-key'], async stage => {
      await stage.hold(1.2);
      await stage.page.keyboard.press('d');
      await stage.hold(1.4);
      await stage.page.keyboard.press('d');
      await stage.hold(1.2);
    }),
    'theme-system': themed(['theme-system-and-tabs'], async stage => {
      const now = stage.take.theme;
      await stage.hold(1.2);
      await stage.page.emulateMedia({ colorScheme: now === 'light' ? 'dark' : 'light' });
      await stage.hold(1.4);
      await stage.page.emulateMedia({ colorScheme: now });
      await stage.hold(1.2);
    }),
    'sidebar-nav': {
      covers: ['shell-sidebar-nav', 'shell-page-enter'],
      app: 'studio',
      viewport: { width: 1280, height: 480 },
      start: [560, 70],
      staging: { parts: [{ at: ENTRIES }, { at: TITLE }, { at: ROWS }], sheet: 16, nudge: [6, 6] },
      open: async page => {
        await serveShows(page);
        await openStudio(page, '/outputs', row('Night watch — OBS'));
        await without(page, SAID);
        await narrow(page, 420);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at(goTo('Controls'), 0.7, 0.7), 0.6);
        await stage.move(await stage.at(goTo('Cameras'), 0.7, 0.7), 0.3);
        await stage.click(goTo('Shows'), { across: 0.7, down: 0.7, seconds: 0.3 });
        await stage.hold(1.4);
        await stage.click(goTo('Outputs'), { across: 0.7, down: 0.7, seconds: 0.4 });
        await stage.hold(1.3);
      }
    },
    'app-first-load': {
      covers: ['shell-app-first-load'],
      app: 'studio',
      viewport: { width: 1000, height: 562 },
      start: [500, 420],
      staging: { parts: [{ at: 'body', as: 'page' }], noPointer: true },
      open: async page => {
        const { world } = await serveShows(page);
        await pinned(page);
        world.wait('/shows');
        const signedIn = new Promise<void>(resolve => signIns.set(page, resolve));
        await page.route(/\/auth\/get-session/u, async route => {
          await signedIn;
          await route.fallback();
        });
        await openArriving(page, `/organisations/${ORGANISATION}/shows`, 'body > main svg');
      },
      play: async stage => {
        await stage.hold(1.2);
        signIns.get(stage.page)?.();
        await stage.page.waitForTimeout(1500);
        await stage.hold(1.8);
        await answer(stage.page);
        await stage.hold(1.6);
      }
    },
    'sidebar-peek': {
      covers: ['shell-sidebar-peek', 'ui-sidebar-peek'],
      app: 'studio',
      viewport: { width: 860, height: 470 },
      start: [330, 330],
      staging: { parts: [{ at: SIDEBAR }], sheet: 16, nudge: [6, 6] },
      open: async page => {
        await serveShows(page);
        await openStudio(page, '/shows', row('Night watch'));
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.move(await stage.at(goTo('Cameras'), 0.5, 0.7), 0.8);
        await stage.hold(0.5);
        await stage.move(await stage.at(goTo('Channels'), 0.6, 0.7), 0.7);
        await stage.hold(0.5);
        await stage.move([330, 330], 0.6);
        await stage.hold(1.1);
      }
    },
    'sidebar-resize': {
      covers: ['shell-sidebar-resize-collapse', 'ui-sidebar-resize'],
      app: 'studio',
      viewport: { width: 1330, height: 480 },
      start: [700, 420],
      staging: {
        sheetAll: true,
        parts: [{ at: SIDEBAR }, { at: BAR }, { at: TITLE }, { at: ROWS }],
        sheet: 16,
        noPointer: true
      },
      open: async page => {
        await serveShows(page);
        await openStudio(page, '/shows', row('Night watch'));
        await narrow(page, 420);
        await without(page, SAID);
      },
      play: async stage => {
        const widen = async (from: number, to: number, seconds: number) => {
          const count = Math.round(seconds * 60);
          for (let i = 1; i <= count; i++) {
            const width = Math.round(from + ((to - from) * i) / count);
            await stage.page.setViewportSize({ width, height: 480 });
            await stage.hold(1 / 60);
          }
        };
        await stage.hold(0.5);
        await widen(1330, 1180, 0.7);
        await stage.hold(0.7);
        await widen(1180, 1330, 0.7);
        await stage.hold(0.7);
        await widen(1330, 720, 1.3);
        await stage.hold(1.3);
      }
    },
    'mobile-sidebar': {
      covers: ['shell-mobile-sidebar-sheet', 'ui-sheet'],
      app: 'studio',
      viewport: PHONE,
      start: [200, 420],
      staging: {
        parts: [{ at: BAR }, { at: TITLE }, { at: '[data-slot="sidebar"][data-mobile="true"]', as: 'over' }],
        sheet: 16,
        noPointer: true
      },
      open: async page => {
        await serveShows(page);
        await openStudio(page, '/outputs', row('Night watch — OBS'));
        await without(page, SAID);
      },
      play: async stage => {
        await stage.hold(0.6);
        await stage.click('[aria-label="Open navigation"]', { seconds: 0.4 });
        await stage.hold(1.3);
        await stage.click('[data-mobile="true"] a:has-text("Shows")', { seconds: 0.5 });
        await stage.hold(1.4);
      }
    },
    'mobile-bar': {
      covers: ['shell-mobile-bar'],
      app: 'studio',
      viewport: { width: 390, height: 260 },
      start: [200, 220],
      staging: { parts: [{ at: BAR }, { at: TITLE }], sheet: 16, noPointer: true },
      open: async page => {
        await serveShows(page);
        await openStudio(page, '/shows', row('Night watch'));
        await without(page, SAID);
      },
      play: async stage => {
        await stage.hold(0.9);
        await stage.click(`${BAR} a:not(:has(svg))`, { seconds: 0.4 });
        await stage.hold(1.6);
      }
    },
    'mobile-account-menu': {
      covers: ['shell-mobile-account-menu'],
      app: 'studio',
      viewport: { width: 390, height: 420 },
      start: [200, 380],
      staging: { parts: [{ at: BAR }, { at: TITLE }, ...OPENED], sheet: 16, noPointer: true },
      open: async page => {
        await pinned(page);
        await serveShows(page);
        await openStudio(page, '/shows', row('Night watch'));
        await without(page, SAID, 'main:has(aside) header:has(h1) > :last-child');
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('[aria-label="Account"]', { seconds: 0.4 });
        await stage.hold(1.4);
        await stage.click('[data-slot="dropdown-menu-item"]:has-text("Night watch")', { seconds: 0.4 });
        await stage.hold(1.4);
      }
    },
    'rail-tooltips': {
      covers: ['shell-rail-tooltips', 'ui-tooltip'],
      app: 'studio',
      viewport: { width: 800, height: 290 },
      start: [130, 90],
      staging: { parts: [{ at: RAIL }, { at: TOOLTIP, as: 'over' }], sheet: 14, nudge: [6, 6] },
      open: async page => {
        await pinned(page);
        await serveShows(page);
        await openStudio(page, '/shows', row('Night watch'));
      },
      play: async stage => {
        const along = [
          '[aria-label="Edit your pins"]',
          `${RAIL} li:nth-child(1)`,
          `${RAIL} li:nth-child(2)`,
          `${RAIL} li:nth-child(3)`,
          `${RAIL} a[href="/account"]`,
          `${RAIL} button:has-text("Sign out")`
        ];
        await stage.hold(0.3);
        for (const [i, at] of along.entries()) {
          await stage.move(await stage.at(at, 0.6, 0.6), i === 0 ? 0.6 : 0.35);
          await stage.hold(0.5);
        }
        await stage.move([130, 200], 0.4);
        await stage.hold(0.8);
      }
    },
    'live-refresh': {
      covers: ['shell-live-refresh'],
      app: 'studio',
      viewport: SMALL,
      start: [470, 400],
      staging: { ...ISOLATED, noPointer: true },
      open: async page => {
        await followed(page);
        await serveOutputs(page);
        await openStudio(page, '/outputs', row('Night watch — OBS'));
        await isolate(page, 'main [role="list"]');
      },
      play: async stage => {
        const { page } = stage;
        const { health, world } = outputsOf(page);
        const say = async (id: string, status: string) => {
          health.set(id, status);
          for (const socket of followers.get(page) ?? []) socket.send('changed');
          await page.waitForTimeout(50);
          await stage.hold(0.45);
          await world.quiet();
          await stage.hold(1.2);
        };
        await stage.hold(1);
        await say(`program:${OUTPUT}`, 'failing');
        await say(`program:${OUTPUT}`, 'healthy');
      }
    },
    'access-refresh': {
      covers: ['shell-access-refresh'],
      app: 'studio',
      viewport: SMALL,
      start: [420, 160],
      staging: {
        parts: [{ at: TITLE }, { at: 'main header:has(h1) a:has(svg)' }, ...OPENED],
        sheet: 18,
        nudge: [6, 6]
      },
      open: async page => {
        const { world } = await serveShows(page);
        await openStudio(page, '/shows', row('Night watch'));
        await narrow(page, 440);
        await without(page, SAID, ROWS);
        const { permissions } = await page.evaluate(
          async id => (await fetch(`/w/typical/organisations/${id}/access`)).json(),
          ORGANISATION
        );
        const refusal = { error: 'forbidden', error_description: 'You may not make shows in this organisation.' };
        await page.route(/\/organisations\/[^/]+\/shows$/u, async route => {
          if (route.request().method() !== 'POST') return route.fallback();
          const left = permissions.filter((name: string) => !name.startsWith('shows.'));
          world.serve('/access', () => ({ permissions: left, changesAt: null }));
          await page.waitForTimeout(100);
          return route.fulfill({ status: 403, json: refusal });
        });
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('a:has-text("New show")', { ...press, seconds: 0.7 });
        await stage.hold(0.5);
        await stage.click(`${DIALOG} input`, { across: 0.6, down: 0.7, seconds: 0.4 });
        await stage.type('Otter evenings', 0.05);
        await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.5 });
        await stage.hold(0.2);
        await stage.page.waitForTimeout(400);
        await stage.hold(1.4);
        await stage.click(`${DIALOG} [data-slot="dialog-close"]`, { seconds: 0.6 });
        await stage.hold(1.2);
      }
    },
    'focus-and-press': desk({
      covers: ['shell-focus-and-press', 'ui-button'],
      controls: ['takeover'],
      gone: [
        'aside section > div > :not(:has(> button)):not(:has(> span))',
        'aside section .aspect-video',
        'aside section select'
      ],
      start: [440, 380],
      before: armed(false),
      play: async stage => {
        const button = (label: string) => `aside button:text-is("${label}")`;
        await stage.hold(0.3);
        await stage.move(await stage.at(button('Disarm'), 0.75, 0.7), 0.6);
        await stage.hold(0.35);
        await stage.move(await stage.at(button('Take over'), 0.8, 0.7), 0.5);
        await stage.hold(0.35);
        await stage.down();
        await stage.hold(0.4);
        await stage.move([560, 380], 0.4);
        await stage.up();
        await stage.hold(0.3);
        await stage.page.locator(button('Disarm')).evaluate(element => element.focus());
        await stage.page.keyboard.press('Shift+Tab');
        await stage.page.keyboard.press('Tab');
        await stage.hold(0.7);
        await stage.page.keyboard.press('Tab');
        await stage.hold(1);
      }
    }),
    'copy-button': {
      covers: ['shell-copy-button', 'ui-copy-button'],
      app: 'studio',
      viewport: SMALL,
      start: [470, 370],
      staging: ISOLATED,
      open: async page => {
        await serveShows(page);
        await openStudio(page, '/settings', '[aria-label="Copy organisation ID"]');
        await isolate(page, 'div:has(> dt):has([aria-label="Copy organisation ID"])');
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label*="opy organisation ID"], [aria-label*="opied"]', {
          across: 0.6,
          down: 0.65,
          seconds: 0.7
        });
        await stage.hold(2.3);
      }
    },
    'field-validation': {
      covers: ['shell-field-validation', 'ui-input-focus'],
      app: 'studio',
      viewport: SMALL,
      start: [470, 385],
      staging: {
        parts: [{ at: `${DIALOG} [data-slot="field"]` }, { at: `${DIALOG} button[type="submit"]` }],
        sheet: 18,
        nudge: [6, 6]
      },
      open: async page => {
        await serveShows(page);
        await openStudio(page, '/shows/new', `${DIALOG} input`);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.7 });
        await stage.hold(1.1);
        await stage.click(`${DIALOG} input`, { across: 0.6, down: 0.7, seconds: 0.5 });
        await stage.type('Otter evenings', 0.06);
        await stage.hold(1.2);
      }
    },
    'sign-out': {
      covers: ['shell-sign-out'],
      app: 'studio',
      viewport: { width: 800, height: 420 },
      start: [160, 330],
      staging: {
        parts: [{ at: `${RAIL} > :last-child button` }, { at: 'main > div:not(.contents, [aria-hidden])' }],
        nudge: [6, 4]
      },
      open: async page => {
        await page.addInitScript(() =>
          localStorage.setItem(
            'studio.accounts',
            JSON.stringify([{ email: 'alex.morgan@example.org', credentialIds: ['cGFzc2tleQ'] }])
          )
        );
        await serveShows(page);
        await openStudio(page, '/shows', row('Night watch'));
      },
      play: async stage => {
        const { promise: given, resolve: give } = Promise.withResolvers<void>();
        await stage.page.route(/\/auth\/sign-out/u, async route => {
          await given;
          await route.fulfill({ json: { success: true } });
        });
        await stage.page.route(/\/auth\/get-session/u, route => route.fulfill({ json: null }));
        await stage.hold(0.4);
        await stage.click(`${RAIL} button:has-text("Sign out")`, { across: 0.6, down: 0.65, seconds: 0.7 });
        await stage.hold(0.6);
        give();
        await stage.page.waitForTimeout(500);
        await stage.hold(3.2);
      }
    }
  }
};
