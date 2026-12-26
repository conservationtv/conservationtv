import type { Page } from 'playwright';
import type { App } from './apps.ts';
import type { Point, Size, Stage, Staging } from './stage.ts';

/** An interaction filmed: its app opened in the state it starts from, then played out. */
export interface Film {
  app: App;
  /** The app beside it, where a film shows two at once (beside.ts). */
  beside?: App;
  /** The entries of interactions/interactions.json it shows. */
  covers: string[];
  viewport: Size;
  /** Where the pointer waits at first. */
  start: Point;
  staging: Staging;
  open: (page: Page) => Promise<void>;
  play: (stage: Stage) => Promise<void>;
}

/** What each file of src/films/ exports as `area`: some of the interactions, by the names of their films. */
export interface Area {
  films: Record<string, Film>;
  /** Entries that no film can show, and why: a menu the system draws, for one. */
  leftOut?: Record<string, string>;
}
