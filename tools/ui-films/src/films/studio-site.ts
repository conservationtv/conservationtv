import { readFileSync } from 'node:fs';
import type { Page } from 'playwright';
import { answer } from '../answers.ts';
import { originOf } from '../apps.ts';
import type { Area, Film } from '../film.ts';
import type { Stage } from '../stage.ts';
import { openArriving, openSite } from '../studio.ts';
import { MENU, TOOLTIP } from '../studio-parts.ts';
import { pinned } from './studio-pins.ts';

// The public site: the about page's scene, which plays by itself, and the header every public page shares.

const SKY = '.about-hero-sky';
const SCENE = `${SKY} > div:last-child`;
const FRAME = `${SCENE} div.pointer-events-auto`;
/** The one with the butterflies in it. */
const MIDDLE = `${FRAME}:has(svg[viewBox="0 0 2.53 2.03"])`;
const TITLE = `${SKY} h1`;
const LEAD = `${SKY} p`;
const ACCOUNT = 'header > div > :last-child';
const NAV = 'header nav[aria-label="Sections"]';
const DOCS = 'article > header';

/** Serves the homepage as it was built: the scenarios answer for the API at its address. */
async function serveHome(page: Page) {
  const home = new URL('../../../../apps/studio/web/build/client/index.html', import.meta.url);
  await page.route(`${originOf('studio')}/`, route =>
    route.fulfill({ contentType: 'text/html', body: readFileSync(home, 'utf8') })
  );
}

interface Scene extends Pick<Film, 'covers' | 'play'> {
  parts: string[];
  without?: string[];
  closest?: number;
}

/** Something of the about page that plays by itself, once the page is there. */
const scene = ({ covers, play, parts, without = [], closest }: Scene): Film => ({
  app: 'studio',
  covers,
  start: [640, 20],
  play,
  viewport: { width: 1280, height: 720 },
  staging: { parts: parts.map(at => ({ at })), without, noPointer: true, ...(closest && { closest }) },
  open: async page => {
    await serveHome(page);
    await openSite(page, '/', TITLE);
  }
});

/** Opens the homepage as something of it comes in, once that has begun to. */
async function arriving(page: Page, selector: string) {
  await serveHome(page);
  await openArriving(page, '/', selector);
  // It is there from the start where the page was built with it, and moves once the app has loaded.
  const moves = () => page.locator(selector).evaluate(element => element.getAnimations().length > 0);
  for (let tries = 0; tries < 600 && !(await moves()); tries++) {
    await page.clock.runFor(1);
    await page.waitForTimeout(10);
  }
}

const signedOut = (page: Page) => answer(page, 'GET', /\/auth\/get-session/u, () => null);

/** Goes to a page of the site's, which comes in the browser's own time. */
async function goes(stage: Stage, selector: string, to: string) {
  await stage.click(selector, { across: 0.8, down: 0.75, seconds: 0.6 });
  await stage.page.locator(to).waitFor({ state: 'attached' });
}

export const area: Area = {
  films: {
    'about-entrance': {
      app: 'studio',
      covers: ['about-hero-entrance'],
      start: [600, 20],
      viewport: { width: 800, height: 520 },
      staging: { parts: [{ at: TITLE }, { at: LEAD }], noPointer: true },
      open: page => arriving(page, TITLE),
      play: stage => stage.hold(3)
    },
    'about-clouds': scene({
      covers: ['about-hero-clouds'],
      parts: [SKY],
      without: [TITLE, LEAD, `${SKY} .blur-3xl`, FRAME],
      play: stage => stage.hold(7)
    }),
    'about-butterflies': scene({
      covers: ['about-hero-butterflies'],
      parts: [MIDDLE],
      closest: 8,
      play: stage => stage.hold(7)
    }),
    'about-fireflies': scene({
      covers: ['about-hero-fireflies'],
      parts: [SKY],
      without: [TITLE, LEAD, `${SKY} .blur-3xl`, FRAME],
      play: stage => stage.hold(7)
    }),
    'about-reflection': scene({
      covers: ['about-hero-reflection'],
      parts: [SCENE],
      without: [FRAME],
      play: stage => stage.hold(6)
    }),
    'about-frame-hover': {
      ...scene({
        covers: ['about-frame-hover'],
        parts: [MIDDLE],
        play: async stage => {
          await stage.hold(0.5);
          await stage.move(await stage.at(MIDDLE, 0.65, 0.65), 0.7);
          await stage.hold(1.4);
          await stage.move([700, 400], 0.6);
          await stage.hold(1.2);
        }
      }),
      start: [700, 400],
      staging: { parts: [{ at: MIDDLE }], closest: 8 }
    },
    'site-account-menu-signed-in': {
      app: 'studio',
      covers: ['site-account-menu-entrance', 'site-header-nav'],
      start: [700, 90],
      viewport: { width: 920, height: 520 },
      staging: { parts: [{ at: ACCOUNT }, { at: TOOLTIP, as: 'over' }] },
      open: async page => {
        await pinned(page);
        await arriving(page, ACCOUNT);
      },
      play: async stage => {
        await stage.hold(1.3);
        const pin = (n: number) => stage.at(`${ACCOUNT} nav[aria-label="Pinned"] a:nth-child(${n})`, 0.7, 0.75);
        await stage.move(await pin(1), 0.6);
        await stage.hold(0.9);
        await stage.move(await pin(2), 0.35);
        await stage.hold(1.2);
      }
    },
    'site-account-menu-signed-out': {
      app: 'studio',
      covers: ['site-account-menu-entrance'],
      start: [600, 20],
      viewport: { width: 800, height: 520 },
      staging: { parts: [{ at: ACCOUNT }], noPointer: true },
      open: async page => {
        await signedOut(page);
        await arriving(page, ACCOUNT);
      },
      play: stage => stage.hold(3)
    },
    'site-header-nav': {
      app: 'studio',
      covers: ['site-header-nav'],
      start: [570, 64],
      viewport: { width: 800, height: 520 },
      staging: { parts: [{ at: NAV }, { at: TITLE }, { at: DOCS }] },
      open: async page => {
        await serveHome(page);
        await openSite(page, '/', NAV);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at(`${NAV} a:nth-child(2)`, 0.8, 0.75), 0.6);
        await stage.hold(0.4);
        await goes(stage, `${NAV} a:nth-child(3)`, DOCS);
        await stage.hold(1.3);
        await goes(stage, `${NAV} a:nth-child(1)`, TITLE);
        await stage.hold(1.6);
      }
    },
    'site-sections-menu': {
      app: 'studio',
      covers: ['site-sections-menu'],
      start: [190, 200],
      viewport: { width: 390, height: 520 },
      staging: { parts: [{ at: 'header button[aria-label="Sections"]' }, { at: MENU, as: 'over' }, { at: DOCS }] },
      open: async page => {
        await serveHome(page);
        await openSite(page, '/', TITLE);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('header button[aria-label="Sections"]', { across: 0.75, down: 0.75 });
        await stage.hold(1.1);
        await goes(stage, `${MENU} :text-is("Docs")`, DOCS);
        await stage.hold(1.6);
      }
    }
  }
};
