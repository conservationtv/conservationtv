import type { Page } from 'playwright';
import type { Film } from './film.ts';
import { keepName } from './answers.ts';
import { openStudio } from './studio.ts';
import { bringTo } from './studio-parts.ts';
import type { World } from './studio-world.ts';

// Getting started, at whichever of its steps a film is of, in a world that keeps where it has got to.

export type SetupStep = 'connector' | 'cameras' | 'channels' | 'layout' | 'publishing';

/** The steps, listed beside the one being taken. */
export const STEPS = 'main nav[aria-label="Steps"] ol';
/** The step being taken: what it is for, what it offers, and how to go on. */
export const STEP = 'main nav[aria-label="Steps"] + div > div';
export const INTRO = `${STEP} > :first-child:has(> h2)`;
export const ONWARDS = `${STEP} > .border-t:last-child`;

/** Keeps where the organisation has got to, for the page to change. */
export function keepSetup(world: World, step: SetupStep | null) {
  let at = step;
  world.serve('/setup', () => ({ step: at }));
  world.on('PUT', /^\/setup$/u, body => {
    at = body.step;
    return { step: at };
  });
}

interface Starting extends Pick<Film, 'covers' | 'start' | 'play'> {
  step: SetupStep | null;
  /** The made-up world, kept as the film needs it. */
  world: (page: Page) => Promise<World>;
  parts: string[];
  /** What of the page isn't used, so what is comes together. */
  without?: string[];
  /** As `isolated`'s. */
  names?: Record<string, [selector: string, says?: string | RegExp]>;
  /** Another page than getting started's, and what is on it once it has come. */
  path?: string;
  ready?: string;
  arrange?: (page: Page) => Promise<void>;
  /** Where the first part goes, from the window's top; none to leave the page where it opens. */
  top?: number | null;
  viewport?: Film['viewport'];
  /** For what happens by itself. */
  noPointer?: boolean;
}

/** A film of a few parts of getting started by themselves. */
export const starting = (film: Starting): Film => {
  const { covers, start, play, step, world, parts, without, names = {}, arrange, top = 64, noPointer } = film;
  const { path = '/get-started', ready = 'main h1', viewport = { width: 640, height: 560 } } = film;
  return {
    app: 'studio',
    covers,
    start,
    play,
    viewport,
    staging: { parts: parts.map(at => ({ at })), without, ...(noPointer && { noPointer }) },
    // Its world first, then the page, and what of it is named, left out and put in place.
    open: async page => {
      keepSetup(await world(page), step);
      await openStudio(page, path, ready);
      for (const [name, [selector, says]] of Object.entries(names)) await keepName(page, name, selector, says);
      if (without) await page.addStyleTag({ content: `${without.join(', ')} { display: none !important }` });
      await arrange?.(page);
      if (top !== null) await bringTo(page, parts[0], top);
    }
  };
};
