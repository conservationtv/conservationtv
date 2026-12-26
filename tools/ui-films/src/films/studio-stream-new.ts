import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import type { Stage } from '../stage.ts';
import { Streams } from '../streams.ts';
import { openStudio } from '../studio.ts';
import { HILLTOP_PI } from '../studio-infrastructure.ts';
import { answer } from '../studio-world.ts';
import { choose, OPENED, PAGE, TITLE, without } from '../studio-parts.ts';

// Making a stream that is published to: its form, and the way it will be delivered, drawn as the form is filled in.

const press = { across: 0.7, down: 0.75 };
const FORM = `${PAGE} form`;
const [NAMES, SOURCE, FROM, TO, DRAWN, SEND] = [1, 2, 3, 4, 5, 6].map(n => `${FORM} > :nth-child(${n})`);
const LIST = '[data-slot="combobox-content"]';

/** The form in two columns, for all that a film uses of it to be close together, without its explanations. */
const layout = (width: number, columns: string, rows: string) => `
  ${PAGE} { max-width: ${width}px !important; margin-left: 0 !important; padding: 12px !important; gap: 14px !important }
  ${FORM} { display: grid !important; grid-template: ${rows} / ${columns} !important; grid-auto-flow: column; gap: 18px 28px !important; align-items: start }
  ${FORM} > * { max-width: none !important; min-width: 0; width: 100% }
  ${FORM} [data-slot="field-description"] { display: none !important }
  ${NAMES} { flex-direction: row !important; gap: 14px !important }
  ${DRAWN} > div { border: 0 !important; padding: 0 !important }`;

interface Making extends Pick<Film, 'covers' | 'play'> {
  parts: string[];
  /** What isn't used of the form. */
  gone?: string[];
  width?: number;
  columns?: string;
  rows?: string;
  height?: number;
  start?: Film['start'];
  /** What to do before the film begins. */
  arrange?: (page: Page) => Promise<void>;
  change?: (streams: Streams) => void;
}

/** A film of the form: what isn't said of it is as for the whole form, in its two columns. */
const making = (film: Making): Film => {
  const { covers, play, parts, gone = [], width = 860, columns = '380px 440px', rows = 'auto auto auto' } = film;
  return {
    app: 'studio',
    covers,
    play,
    viewport: { width: width + 120, height: film.height ?? 620 },
    start: film.start ?? [430, 330],
    staging: { parts: [...parts.map(at => ({ at })), { at: LIST, as: 'over' }, ...OPENED], nudge: [4, 6] },
    open: async page => {
      const streams = await Streams.over(page);
      film.change?.(streams);
      await openStudio(page, '/streams/new', `${FORM} button[type="submit"]`);
      await page.addStyleTag({ content: layout(width, columns, rows) });
      await without(page, `${PAGE} > a`, ...gone);
      await film.arrange?.(page);
    }
  };
};

const gateway = (name: string) => `${TO} label:has-text("${name}")`;

async function tick(stage: Stage, name: string) {
  await stage.click(gateway(name), { across: 0.9, down: 0.7, seconds: 0.55 });
}

export const area: Area = {
  films: {
    'stream-new': making({
      covers: ['stream-new-flow'],
      parts: [FORM, TITLE],
      gone: [
        `${PAGE}:has(form) > header`,
        `${PAGE} [data-slot="page-tabs-bar"], ${PAGE} [data-slot="tabs-content"], ${PAGE} header button`,
        `${DRAWN} ul`
      ],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(`${NAMES} input[name="name"]`, { across: 0.6, down: 0.7, seconds: 0.7 });
        await stage.type('Hide feeder', 0.06);
        await stage.click(`${NAMES} input[name="code"]`, { across: 0.6, down: 0.7, seconds: 0.4 });
        await stage.type('HIDE', 0.08);
        await stage.hold(0.2);
        await choose(stage, `${FROM} select`, HILLTOP_PI, 0.6);
        await stage.hold(0.5);
        await tick(stage, 'Hilltop Enclosure MediaMTX');
        await stage.hold(0.6);
        await tick(stage, 'conservation.tv');
        await stage.hold(0.9);
        await stage.click(`${SEND} button`, { ...press, seconds: 0.6 });
        await stage.hold(0.8);
        await answer(stage.page);
        await stage.hold(1.9);
      }
    }),
    'stream-new-drawn': making({
      covers: ['stream-new-proposal'],
      width: 460,
      columns: '1fr',
      rows: 'auto auto',
      parts: [`${TO} > div`, DRAWN],
      gone: [`${PAGE} > header`, NAMES, SOURCE, FROM, SEND, `${TO} > legend`],
      start: [420, 200],
      change: streams => streams.world.wait('POST /plan/proposals'),
      play: async stage => {
        await stage.hold(1);
        await answer(stage.page);
        await stage.hold(1);
        for (const name of ['Hilltop Enclosure MediaMTX', 'conservation.tv']) {
          await tick(stage, name);
          await stage.hold(1.3);
        }
        await stage.hold(0.8);
      }
    }),
    'stream-new-source': making({
      covers: ['stream-new-source'],
      width: 460,
      columns: '1fr',
      rows: 'auto auto auto',
      parts: [SOURCE, FROM, TO],
      gone: [`${PAGE} > header`, NAMES, DRAWN, SEND],
      start: [240, 330],
      play: async stage => {
        await stage.hold(0.6);
        await stage.click(`${SOURCE} label[for="source-camera"]`, { across: 0.6, down: 0.6, seconds: 0.7 });
        await stage.hold(0.9);
        await stage.click('#camera-search', { across: 0.5, down: 0.7, seconds: 0.5 });
        await stage.type('badg', 0.09);
        await stage.hold(0.4);
        await stage.click(`${LIST} [role="option"]`, { across: 0.5, down: 0.7, seconds: 0.4 });
        await stage.hold(1.7);
      }
    }),
    'stream-new-camera': making({
      covers: ['stream-new-camera-search', 'ui-combobox'],
      width: 420,
      columns: '1fr',
      rows: 'auto',
      parts: [FROM],
      gone: [`${PAGE} > header`, NAMES, SOURCE, TO, DRAWN, SEND],
      start: [380, 260],
      arrange: async page => {
        await page.locator(`${SOURCE} label[for="source-camera"]`).dispatchEvent('click');
        await page.locator('#camera-search').waitFor();
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('#camera-search', { across: 0.5, down: 0.7, seconds: 0.7 });
        await stage.hold(1);
        await stage.type('ed', 0.16);
        await stage.hold(0.8);
        await stage.click(`${LIST} [role="option"]:has-text("Hedgehog")`, { across: 0.5, down: 0.7, seconds: 0.5 });
        await stage.hold(1.7);
      }
    })
  }
};
