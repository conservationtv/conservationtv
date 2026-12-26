import type { Page } from 'playwright';
import { keepName } from './answers.ts';
import type { Film } from './film.ts';
import type { Stage } from './stage.ts';
import { openStudio } from './studio.ts';
import { ALERT, bringTo, DIALOG, OPENED } from './studio-parts.ts';
import { answer } from './studio-world.ts';

// Films of a few of a page's controls by themselves, each a part of its own.

/** Pressing a button clear of its words. */
export const press = { across: 0.8, down: 0.75 };

interface Isolated extends Pick<Film, 'covers' | 'start' | 'play'> {
  /** The page under the organisation, and what is on it once it has come. */
  path: string;
  ready: string;
  /** Names for what only its words tell apart: each a selector, and what it says. In `parts`, `marked` finds it. */
  names?: Record<string, [selector: string, says?: string | RegExp]>;
  /** The controls used and what they change, and nothing else of the page: the first goes at the top. */
  parts: string[];
  /** What is taken out of the page, so what is left comes together. */
  without?: string[];
  /** What to answer the page with, before it is opened. */
  world?: (page: Page) => Promise<void>;
  /** What more to do once the page is there. */
  arrange?: (page: Page) => Promise<void>;
  /** Where the first part goes, from the top of the window, under its header; and none to leave the page where it opens. */
  top?: number | null;
  viewport?: Film['viewport'];
  /** Leaves dialogs where they open, for one as tall as the window: they open just under the parts otherwise. */
  tall?: boolean;
}

/** Has dialogs open under the lowest of what some selectors find: a clear film has nothing behind them. */
async function openUnder(page: Page, selectors: string[]) {
  const boxes = await page
    .locator(selectors.join(', '))
    .evaluateAll(found => found.map(element => element.getBoundingClientRect().bottom));
  const top = Math.round(Math.max(...boxes) + 18);
  const placed = `top: ${top}px !important; --tw-translate-y: 0px !important`;
  await page.addStyleTag({ content: `${DIALOG}, ${ALERT} { ${placed} }` });
}

/** A film of some controls of a page by themselves, and what opens over them. */
export function isolated(film: Isolated): Film {
  const { covers, start, play, path, ready, names = {}, parts, without, world, arrange, top = 64, tall = false } = film;
  // Narrow, so what is at either end of a row is close, and short, so what opens over it is too.
  const { viewport = { width: 640, height: 520 } } = film;
  return {
    app: 'studio',
    covers,
    start,
    play,
    viewport,
    staging: { parts: [...parts.map(at => ({ at })), ...OPENED], without },
    // Each thing in its turn, those the film has.
    open: async page => {
      await world?.(page);
      await openStudio(page, path, ready);
      for (const [name, [selector, says]] of Object.entries(names)) await keepName(page, name, selector, says);
      await arrange?.(page);
      if (top !== null) await bringTo(page, parts[0], top);
      if (!tall) await openUnder(page, parts);
    }
  };
}

/** Presses something that is answered with a page or a dialog, waiting as the app does until the film answers. */
export async function answered(stage: Stage, selector: string, { seconds = 0.6, spins = 0.7, held = 1.4 } = {}) {
  await stage.click(selector, { ...press, seconds });
  await stage.hold(spins);
  await answer(stage.page);
  await stage.hold(held);
}

/** Goes on until something is there: the page takes what it is told in its own time, and in the film's. */
export async function until(stage: Stage, selector: string) {
  for (let tries = 0; !(await stage.page.locator(selector).count()); tries++) {
    if (tries > 60) throw new Error(`${selector} never came`);
    await stage.hold(0.05);
    await stage.page.waitForTimeout(30);
  }
}

/** Something a tall dialog opens on top of, which is not seen while it is open. */
export const under = (selector: string) => `body:not(:has(${DIALOG})) ${selector}`;
