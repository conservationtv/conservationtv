import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import type { Stage } from '../stage.ts';
import { BADGER, HILLTOP_GATEWAY, ONLINE, openStream, Streams } from '../streams.ts';
import type { Listed } from '../studio-infrastructure.ts';
import { answer } from '../studio-world.ts';
import {
  ALERT,
  choose,
  DIALOG,
  dialogsAt,
  mark,
  marked,
  OPENED,
  PAGE,
  PANE,
  retype,
  TITLE,
  without
} from '../studio-parts.ts';
import { openStudio } from '../studio.ts';

// A stream's own page: its name and source, how it is delivered, its traffic and its recorders. Each film has only the
// few things it uses, close together, with its dialogs beside them.

const press = { across: 0.8, down: 0.75 };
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
  facts: [...HEAD, TABS, DELIVERY, TRAFFIC, DELETE],
  delivery: [...HEAD, TABS, FACTS, TRAFFIC, DELETE],
  traffic: [...HEAD, TABS, FACTS, DELIVERY, DELETE],
  delete: [...HEAD, TABS, FACTS, DELIVERY, TRAFFIC]
};

interface Opened extends Pick<Film, 'covers' | 'play'>, Partial<Pick<Film, 'start' | 'staging' | 'viewport'>> {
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
  arrange?: (page: Page) => Promise<void>;
}

/** The streams of a take, for its film to change as it plays: two takes may record at once. */
const kept = new WeakMap<Page, Streams>();
const streamsOf = (stage: Stage) => kept.get(stage.page)!;

/** A film of a few things on a stream's page. */
function onStream(film: Opened): Film {
  const { stream = BADGER, query = '', ready = DELIVERY, change, gone, width, parts, arrange, ...rest } = film;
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
      const box = (await page.locator(PAGE).boundingBox())!;
      await dialogsAt(page, Math.round(box.x + width + 12), Math.round(box.y + 12));
    },
    ...rest
  };
}

/** Sends what a dialog has, which spins until it is answered. */
async function send(stage: Stage, button: string) {
  await stage.click(button, { ...press, seconds: 0.5 });
  await stage.hold(0.8);
  await answer(stage.page);
}

const field = (name: string) => `${DIALOG} [data-slot="field"]:has(> label:text-is("${name}"))`;
/** The sizes among a dialog's fields, and the choices that are not of them. */
const SIZES = `${DIALOG} [data-slot="field"]:has([data-slot="toggle-group"])`;
const SELECTS = `${DIALOG} [data-slot="field"]:has(select)`;
const select = (name: string) => `${field(name)} select`;
const row = (name: string) => `${ROW}:has([data-slot="item-title"]:has-text("${name}"))`;
const inRow = (name: string, button: string) => `${row(name)} button:text-is("${button}")`;

const recorder = (exposureId: string) => ({
  id: '019f0000-0000-7000-8000-000000000901',
  kind: 'archive',
  exposureId,
  createdAt: '2026-05-29T08:12:00.000Z'
});
const RECORDING = [...HEAD, WORDS];
const RECORDERS = [
  `${TABS} [role="tab"]:nth-child(2)`,
  `${PANEL} > section > :has(h2) button`,
  `${PANEL} > section > :nth-child(2)`
];

export const area: Area = {
  films: {
    'stream-rename': onStream({
      covers: ['stream-rename'],
      width: 380,
      gone: [TABS, `${PAGE} > a`, DELIVERY, TRAFFIC, DELETE, `${FACTS} dl > :nth-child(n + 3)`],
      parts: [TITLE, `${FACTS} dl > div`],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(`${FACTS} button:text-is("Rename")`, { ...press, seconds: 0.7 });
        await stage.hold(0.6);
        await retype(stage, `${DIALOG} input[name="name"]`, 'Badger sett', 0.06);
        await stage.hold(0.2);
        await stage.click(`${DIALOG} input[name="code"]`, { across: 0.6, seconds: 0.4 });
        await stage.type('SETT', 0.09);
        await stage.hold(0.2);
        await send(stage, `${DIALOG} button[type="submit"]`);
        await stage.hold(1.6);
      }
    }),
    'stream-swap-source': onStream({
      covers: ['stream-swap-source'],
      width: 480,
      gone: [...HEAD, TABS, TRAFFIC, DELETE, `${FACTS} dl > :not(:nth-child(3))`, GROUPS, `${DELIVERY} > :has(h2)`],
      parts: [`${FACTS} dl > div`, DIAGRAM],
      play: async stage => {
        await stage.hold(0.6);
        await choose(stage, `${FACTS} select`, '019e20c2-7d1e-765a-9806-f986d7ab9751', 0.7);
        await stage.hold(0.9);
        await answer(stage.page);
        await stage.hold(1.7);
      }
    }),
    'stream-delete': onStream({
      covers: ['stream-delete'],
      width: 380,
      gone: [...BUT.delete.filter(at => at !== `${PAGE} > header`), `${DELETE} p`],
      parts: [TITLE, DELETE, `${PAGE}:not(:has(> a))`],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(`${DELETE} button`, { ...press, seconds: 0.7 });
        await stage.hold(0.9);
        await send(stage, `${ALERT} button:text-is("Delete")`);
        await stage.hold(1.8);
      }
    }),
    'delivery-add': onStream({
      covers: ['delivery-add'],
      width: 468,
      gone: [
        ...BUT.delivery,
        WORDS,
        SIZES,
        `${ROW} [data-slot="item-content"] > :not([data-slot="item-title"])`,
        `${ROW} button`,
        `${GROUPS} > h3`
      ],
      parts: [`${DELIVERY} > :has(h2) button`, DIAGRAM, GROUPS],
      change: streams => {
        const stream = streams.find(BADGER);
        stream.exposures = stream.exposures.filter(({ gatewayId }: Listed) => gatewayId !== ONLINE);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(`${DELIVERY} > :has(h2) button`, { ...press, seconds: 0.7 });
        await stage.hold(0.7);
        await choose(stage, select('Gateway'), ONLINE, 0.5);
        await stage.hold(0.8);
        await choose(stage, select('Takes the stream from'), streamsOf(stage).find(BADGER).exposures[0].id, 0.5);
        await stage.hold(0.8);
        await choose(stage, select('Sent by'), '019ccc6f-daad-7601-953f-32b356f4e85a', 0.5);
        await stage.hold(0.8);
        await send(stage, `${DIALOG} button[type="submit"]`);
        await stage.hold(1.8);
      }
    }),
    'delivery-edit': onStream({
      covers: ['delivery-edit'],
      width: 380,
      gone: [
        ...BUT.delivery,
        SIZES,
        `${DELIVERY} > :has(h2)`,
        DIAGRAM,
        `${GROUPS}:not(:last-child)`,
        'details',
        `${ROW} button + button`
      ],
      parts: [GROUPS],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(inRow('conservation.tv', 'Edit'), { ...press, seconds: 0.7 });
        await stage.hold(0.8);
        await choose(stage, select('Takes the stream from'), '', 0.5);
        await stage.hold(1.1);
        await send(stage, `${DIALOG} button[type="submit"]`);
        await stage.hold(1.8);
      }
    }),
    'delivery-sizes': onStream({
      covers: ['delivery-sizes'],
      width: 380,
      gone: [
        ...BUT.delivery,
        SELECTS,
        `${DELIVERY} > :has(h2)`,
        DIAGRAM,
        `${GROUPS}:not(:last-child)`,
        'details',
        `${ROW} button + button`
      ],
      parts: [GROUPS],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(inRow('conservation.tv', 'Edit'), { ...press, seconds: 0.7 });
        await stage.hold(0.8);
        for (const size of ['720p', '360p']) {
          await stage.click(`${DIALOG} button:text-is("${size}")`, { ...press, seconds: 0.45 });
          await stage.hold(0.5);
        }
        await send(stage, `${DIALOG} button[type="submit"]`);
        await stage.hold(1.8);
      }
    }),
    'delivery-remove': onStream({
      covers: ['delivery-remove'],
      width: 468,
      gone: [
        ...BUT.delivery,
        `${DELIVERY} > :has(h2)`,
        `${ROW} [data-slot="item-content"] > :not([data-slot="item-title"])`,
        `${ROW} button:not(:last-child)`,
        `${GROUPS} > h3`
      ],
      parts: [DIAGRAM, GROUPS],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(inRow('conservation.tv', 'Remove'), { ...press, seconds: 0.7 });
        await stage.hold(0.9);
        await send(stage, `${ALERT} button:text-is("Remove")`);
        await stage.hold(1.8);
      }
    }),
    'delivery-decisions': onStream({
      covers: ['delivery-decisions'],
      width: 620,
      gone: [
        ...BUT.delivery,
        `${DELIVERY} > :has(h2)`,
        DIAGRAM,
        `${GROUPS}:not(:last-child)`,
        `${GROUPS} > h3`,
        `${ROW} button`
      ],
      parts: [ROW],
      start: [360, 240],
      change: streams => {
        streams.rules = ['carrier', 'observer'];
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(`${GROUPS}:last-child summary`, { across: 0.3, down: 0.8, seconds: 0.7 });
        await stage.hold(2.4);
      }
    }),
    'delivery-none': onStream({
      covers: ['delivery-empty'],
      width: 460,
      gone: [...HEAD, TABS, FACTS, DELETE, `${DELIVERY} > :has(h2)`, `${TRAFFIC} > :has(h2)`],
      parts: [`${PANEL} [data-slot="empty"]`, `${TRAFFIC} > p`],
      change: streams => {
        streams.find(BADGER).exposures = [];
      },
      staging: { parts: [{ at: `${PANEL} [data-slot="empty"]` }, { at: `${TRAFFIC} > p` }], noPointer: true },
      play: stage => stage.hold(2.4)
    }),
    'recorder-add': onStream({
      covers: ['recorder-add'],
      query: '?tab=recording',
      ready: `${PANEL} button`,
      width: 380,
      gone: RECORDING,
      parts: RECORDERS,
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(`${PANEL} > section > :has(h2) button`, { ...press, seconds: 0.7 });
        await stage.hold(0.7);
        await choose(stage, select('Delivery'), '019e7c38-494c-70d6-9877-b1ae8f5d2598', 0.5);
        await stage.hold(0.4);
        await stage.click(`${DIALOG} input[name="kind"]`, { across: 0.6, seconds: 0.4 });
        await stage.type('archive', 0.07);
        await stage.hold(0.2);
        await send(stage, `${DIALOG} button[type="submit"]`);
        await stage.hold(1.8);
      }
    }),
    'recorder-edit': onStream({
      covers: ['recorder-edit'],
      query: '?tab=recording',
      ready: ROW,
      width: 380,
      gone: [...RECORDING, TABS, `${PANEL} > section > :has(h2)`, `${ROW} button + button`],
      parts: [ROW],
      change: streams => streams.find(BADGER).recorders.push(recorder('019e7c90-a69a-71b4-bea3-179f708fc248')),
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(`${ROW} button:text-is("Edit")`, { ...press, seconds: 0.7 });
        await stage.hold(0.7);
        await choose(stage, select('Delivery'), '019e7c38-494c-70d6-9877-b1ae8f5d2598', 0.5);
        await stage.hold(0.6);
        await send(stage, `${DIALOG} button[type="submit"]`);
        await stage.hold(1.7);
      }
    }),
    'recorder-remove': onStream({
      covers: ['recorder-remove'],
      query: '?tab=recording',
      ready: ROW,
      width: 380,
      gone: [...RECORDING, TABS, `${PANEL} > section > :has(h2)`, `${ROW} button:first-child`],
      parts: [ROW, `${PANEL} [data-slot="empty"]`],
      change: streams => streams.find(BADGER).recorders.push(recorder('019e7c90-a69a-71b4-bea3-179f708fc248')),
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(`${ROW} button:text-is("Remove")`, { ...press, seconds: 0.7 });
        await stage.hold(0.9);
        await send(stage, `${ALERT} button:text-is("Remove")`);
        await stage.hold(1.7);
      }
    })
  }
};
void [PANE, mark, marked, HILLTOP_GATEWAY, openStudio];
