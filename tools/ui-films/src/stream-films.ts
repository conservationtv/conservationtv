import type { Page } from 'playwright';
import type { Film } from './film.ts';
import type { Stage } from './stage.ts';
import { BADGER, openStream, Streams } from './streams.ts';
import { ALERT, DIALOG, dialogsAt, dialogsUnder, OPENED, PAGE, without } from './studio-parts.ts';

// Films of a stream's own page: each has only the few things it uses, close together, with its dialogs beside them.

/** Pressing a button clear of its words. */
export const press = { across: 0.8, down: 0.75 };
const TABS = `${PAGE} [data-slot="page-tabs-bar"]`;
const PANEL = `${PAGE} [data-slot="tabs-content"]`;
const [FACTS, DELIVERY, TRAFFIC, DELETE] = [1, 2, 3, 4].map(n => `${PANEL} > section:nth-child(${n})`);
const DIAGRAM = `${DELIVERY} > div:has(section > div svg)`;
const GROUPS = `${DELIVERY} > section`;
const ROW = `${PANEL} [data-slot="item"]`;
/** Under each thing's name, what is said of it, and the page's words that a film of one thing doesn't need. */
const WORDS = `${PANEL} > section > :has(h2) > :has(h2)`;
const DIALOG_WORDS = `${DIALOG} [data-slot="dialog-description"], ${DIALOG} [data-slot="field-description"], ${DIALOG} [data-slot="dialog-close"]`;

/** The page `width` wide at the window's edge, its own padding and gaps no more than a film needs. */
const narrow = (width: number) => `
  ${PAGE} { max-width: ${width}px !important; margin-left: 0 !important; padding: 12px !important; gap: 14px !important }
  ${PANEL} { gap: 14px !important } ${PANEL} > section { gap: 12px !important; border: 0 !important; padding: 0 !important }
  ${DIAGRAM} { border: 0 !important; padding: 0 !important }
  ${DIALOG}, ${ALERT} { width: 330px !important; max-width: 330px !important }`;

/** What each film leaves out: everything but what it names. */
const HEAD = [`${PAGE} > a`, `${PAGE} > header`];
const BUT = {
  delivery: [...HEAD, TABS, FACTS, TRAFFIC, DELETE],
  traffic: [...HEAD, TABS, FACTS, DELIVERY, DELETE, `${TRAFFIC} h2`, `${TRAFFIC} h2 + p`],
  delete: [...HEAD, TABS, FACTS, DELIVERY, TRAFFIC]
};

export interface Opened extends Pick<Film, 'covers' | 'play'>, Partial<Pick<Film, 'start' | 'staging' | 'viewport'>> {
  stream?: string;
  query?: string;
  ready?: string;
  /** What is different of the streams, before the page is opened. */
  change?: (streams: Streams) => void;
  /** What isn't shown, as CSS finds it. */
  gone: string[];
  /** The page's width, which dialogs open just past. */
  width: number;
  parts: string[];
  /** Has dialogs open under the first of the parts, rather than beside them all. */
  dialog?: 'under';
  arrange?: (page: Page) => Promise<void>;
}

/** A stream's page by its parts, and what leaves only one of its tab's sections. */
export const STREAM = { TABS, PANEL, FACTS, DELIVERY, TRAFFIC, DELETE, DIAGRAM, GROUPS, ROW, WORDS, HEAD, BUT };

/** The streams of a take, for its film to change as it plays: two takes may record at once. */
const kept = new WeakMap<Page, Streams>();
export const streamsOf = (stage: Stage) => kept.get(stage.page)!;

/** A film of a few things on a stream's page. */
export function onStream(film: Opened): Film {
  const { stream = BADGER, query = '', ready = DELIVERY, change, gone, width, parts, dialog, arrange, ...rest } = film;
  return {
    app: 'studio',
    viewport: { width: 1000, height: 640 },
    start: [width - 60, 220],
    staging: { parts: [...parts.map(at => ({ at })), ...OPENED], nudge: [4, 6] },
    open: async page => {
      const streams = await Streams.over(page);
      kept.set(page, streams);
      change?.(streams);
      await openStream(page, stream, ready, query);
      await page.addStyleTag({ content: narrow(width) });
      await without(page, DIALOG_WORDS, ...gone);
      await arrange?.(page);
      if (dialog === 'under') return dialogsUnder(page, parts[0]);
      const box = (await page.locator(PAGE).boundingBox())!;
      await dialogsAt(page, Math.round(box.x + width + 12), Math.round(box.y + 12));
      return undefined;
    },
    ...rest
  };
}
