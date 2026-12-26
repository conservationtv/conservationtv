import type { Page } from 'playwright';
import type { Film } from './film.ts';
import type { Part, Stage, Staging } from './stage.ts';
import { openStudio } from './studio.ts';
import { answer, type World } from './studio-world.ts';

// What the studio's films have in common: its parts by name, and putting a page where a film wants it.

export const DIALOG = '[data-slot="dialog-content"]';
export const ALERT = '[data-slot="alert-dialog-content"]';
export const MENU = '[data-slot="dropdown-menu-content"]';
export const POPOVER = '[data-slot="popover-content"]';
export const SELECT = '[data-slot="select-content"]';
export const TOOLTIP = '[data-slot="tooltip-content"]';
/** What opens over the page. */
export const OPENED = [DIALOG, ALERT, MENU, POPOVER, SELECT, TOOLTIP].map(at => ({ at, as: 'over' as const }));
/** The pane every page is in, with its sidebar. */
export const PANE = 'main';
/** The whole window: the rail of pins, the pane and the canvas they are on. */
export const WINDOW = 'div:has(> main)';

/** A mark a film puts on an element, for its selectors to say. */
export const marked = (name: string) => `[data-film="${name}"]`;

/** Marks the first thing a selector of Playwright's finds, as CSS has none for words. */
export async function mark(page: Page, selector: string, name: string) {
  await page
    .locator(selector)
    .first()
    .evaluate((element, name) => element.setAttribute('data-film', name), name);
}

/** Scrolls the page until something is `top` from the window's, making the page longer if it has to. */
export async function bringTo(page: Page, selector: string, top: number) {
  await page
    .locator(selector)
    .first()
    .evaluate((element, top) => {
      const scroller = element.closest('[data-slot="scroll-area-viewport"]');
      const inside = scroller?.firstElementChild;
      if (!scroller || !(inside instanceof HTMLElement)) throw new Error('Nothing scrolls it');
      // What comes above it pushes it down, as at the top of a page.
      scroller.setAttribute('style', `${scroller.getAttribute('style') ?? ''};overflow-anchor:none`);
      inside.style.paddingBottom = '1200px';
      inside.style.paddingTop = '400px';
      scroller.scrollTop += element.getBoundingClientRect().top - top;
    }, top);
}

/**
 * Goes to a page and back before the film, so that it rises in whole when it is opened: the first time, what it needs
 * is read as it is opened, and only its frame rises.
 */
export async function visited(page: Page, link: string, there: string, back: string) {
  await page.locator(link).first().click();
  await cameBack(page, there, back);
}

/** The same, for a page the film comes to without a link to it: `path` is where it is on the studio's site. */
export async function readAhead(page: Page, path: string, there: string, back: string) {
  // What React Router leaves for its own tools: the app goes there by itself, and so keeps what it reads.
  await page.evaluate(path => void globalThis.__reactRouterDataRouter?.navigate(path), path);
  await cameBack(page, there, back);
}

async function cameBack(page: Page, there: string, back: string) {
  await page.locator(there).first().waitFor();
  // Everything on it, not only what is waited for.
  await page.waitForTimeout(600);
  await page.goBack();
  await page.locator(back).first().waitFor();
  // Off what was pressed, which would begin the film lit; and it rises in on the way back too.
  await page.mouse.move(0, 0);
  await page.waitForTimeout(600);
}

interface Router {
  navigate: (path: string) => Promise<void>;
}

declare global {
  var __reactRouterDataRouter: Router | undefined;
}

export const ROOM = marked('room');

/**
 * Has dialogs open right over what a selector finds, level with its top, rather than in the middle of the window: a
 * clear film fades out what they cover, so all of it is looked at from as near as can be.
 */
export async function dialogsOver(page: Page, selector: string) {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`Nothing at ${selector}`);
  await page.addStyleTag({
    content: `${DIALOG}, ${ALERT} { left: ${box.x + box.width / 2}px !important; top: ${Math.max(12, box.y)}px !important; --tw-translate-y: 0px !important }`
  });
}

/** What a page has in it, in the middle of its pane: its header and all under that. */
export const PAGE = 'div[class="@container/page"] > div';

/** Takes out of a page what a film doesn't use, so what it does is close together. */
export async function without(page: Page, ...selectors: string[]) {
  await page.addStyleTag({ content: `${selectors.join(', ')} { display: none !important }` });
  await page.waitForTimeout(200);
}

interface Room {
  /** How much further it goes than what is there. */
  below?: number;
  above?: number;
  aside?: number;
  /** How tall it is altogether, rather than `below`. */
  height?: number;
}

/**
 * Keeps room on the stage around what a selector finds, for what the film adds there: a part (`ROOM`) with nothing in
 * it, which its sheet goes behind from the start.
 */
export async function room(page: Page, selector: string, { below = 0, above = 0, aside = 0, height }: Room = {}) {
  await page.locator(selector).evaluateAll(
    (found, { below, above, aside, height }) => {
      const boxes = found.map(element => element.getBoundingClientRect());
      const left = Math.min(...boxes.map(box => box.left)) - aside;
      const top = Math.min(...boxes.map(box => box.top)) - above;
      const right = Math.max(...boxes.map(box => box.right)) + aside;
      const bottom = height ? top + height : Math.max(...boxes.map(box => box.bottom)) + below;
      const kept = document.createElement('div');
      kept.dataset.film = 'room';
      kept.style.cssText = `position:fixed;pointer-events:none;left:${left}px;top:${top}px;width:${right - left}px;height:${bottom - top}px`;
      document.body.append(kept);
    },
    { below, above, aside, height }
  );
}

/** Selects all that is in a field and types over it. */
export async function retype(stage: Stage, selector: string, text: string, each?: number) {
  await stage.click(selector, { across: 0.5 });
  await stage.hold(0.15);
  await stage.page.locator(selector).first().selectText();
  await stage.hold(0.2);
  await stage.type(text, each);
}

/** The same for something no selector of CSS's finds, or that has others like it to come. */
export async function putAway(page: Page, away: string[]) {
  for (const selector of away)
    await page.locator(selector).evaluateAll(found => {
      for (const element of found) element.setAttribute('data-film-away', '');
    });
  await without(page, '[data-film-away]');
}

interface Only {
  parts: Part[];
  /** CSS for the page. */
  hide: string;
}

interface Arrival {
  /** The link in the sidebar that goes to the page. */
  link: string;
  /** What is on the page once it has come. */
  ready: string;
  /** What the page reads, which keeps it waiting. */
  reads: string[];
  /** The page it is opened from, with something there to know it has come by. */
  from: [path: string, ready: string];
  /** What the made-up world is to say of it. */
  world: (page: Page) => Promise<World>;
  /** What to do once it is there. */
  after?: (stage: Stage) => Promise<void>;
  /** What of it to show, and what else to leave out: the whole pane, unless it says. */
  only?: Only;
}

/** A film of a page opened from the sidebar over a connection slow enough to see it wait. */
export function arrival(covers: string[], { link, ready, reads, from, world, after, only }: Arrival): Film {
  return {
    app: 'studio',
    covers,
    viewport: { width: 1280, height: 720 },
    start: [660, 420],
    staging: { parts: only?.parts ?? [{ at: PANE, as: 'card' }] },
    open: async page => {
      const opened = await world(page);
      opened.wait(...reads);
      await openStudio(page, ...from);
      if (only) await page.addStyleTag({ content: only.hide });
    },
    play: async stage => {
      await stage.hold(0.4);
      await stage.click(`${PANE} a:has-text("${link}")`, { across: 0.8, down: 0.75, seconds: 0.8 });
      await stage.hold(1.1);
      await answer(stage.page);
      // Its own clock has to pass for the page to take what came.
      for (let tries = 0; (await stage.page.locator(ready).count()) === 0; tries++) {
        if (tries > 40) throw new Error(`${ready} never came`);
        await stage.hold(0.05);
      }
      await stage.hold(after ? 0.7 : 1.4);
      await after?.(stage);
    }
  };
}

/** What a page is called, with its status beside it. */
export const TITLE = 'main header:has(h1) > :first-child';
/** What a page or a section says of itself under its name: more than a film of one thing in it needs. */
export const SAID = 'main header:has(h1) p, main section > div p.max-w-2xl';

/** On an output's page, all but its title, for a film that ends by opening one. */
export const ELSEWHERE = ['item', 'spinner'].map(part => `main:has([data-slot="page-tabs-bar"]) [data-slot="${part}"]`);

interface Isolated {
  /** What Playwright's selectors find as the page opens. */
  away?: string[];
  /** What selectors of CSS's find, whenever it comes. */
  gone?: string[];
  /** Room under it for what the film adds. */
  below?: number;
}

/** A window narrow enough for a whole row to be read, with what is isolated in it in the middle, where dialogs open. */
export const SMALL = { width: 860, height: 560 };
export const ISOLATED: Staging = {
  parts: [{ at: marked('kept') }, { at: ROOM }, ...OPENED],
  sheet: 18,
  nudge: [6, 6]
};

/** Leaves of the page only the first thing a selector finds, less what is put away in it, in the middle of the window. */
export async function isolate(page: Page, selector: string, { away = [], gone = [], below = 0 }: Isolated = {}) {
  await without(page, SAID, ...gone);
  await putAway(page, away);
  await mark(page, selector, 'kept');
  const { height } = (await page.locator(marked('kept')).boundingBox())!;
  await bringTo(page, marked('kept'), (SMALL.height - height - below) / 2);
  await room(page, marked('kept'), { below });
}

/** Chooses from a select. The system draws its list, which isn't in the page, so only the choice shows. */
export async function choose(stage: Stage, select: string, value: string, seconds?: number) {
  const found = stage.page.locator(select).first();
  await found.evaluate(element => element.addEventListener('mousedown', event => event.preventDefault()));
  await stage.click(select, { across: 0.8, down: 0.75, seconds });
  await stage.hold(0.35);
  await found.selectOption(value);
}
