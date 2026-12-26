import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import { openGoingLive, seeLive, settle, type GoingLive } from '../going-live.ts';
import type { Stage } from '../stage.ts';
import { choose, PAGE, without } from '../studio-parts.ts';

// Going live from this browser: the picture with its badge, and beside it what is pressed and what is said.

const ROOT = '[data-film="live"]';
const LOOK = `${ROOT} > .aspect-video`;
const CONTROLS = `${ROOT} > :last-child`;
const SOURCE = `${ROOT} [aria-label="What to send"]`;
const DEVICES = `${ROOT} .grid:has(> [data-slot="field"])`;
const press = { across: 0.8, down: 0.75 };

/** The picture on the left; on the right the controls, and under them what the page says. */
const LAYOUT = `
  ${PAGE} { max-width: 780px !important; margin-left: 0 !important; padding: 12px !important }
  ${ROOT} { display: grid !important; grid-template: auto auto auto 1fr / 420px 290px; gap: 14px 28px !important; align-items: start }
  ${LOOK} { grid-row: 1 / 5 } ${CONTROLS} { grid-row: 1; grid-column: 2 }
  ${ROOT} > p { grid-column: 2 }
  ${DEVICES} { grid-template-columns: 1fr !important }`;

const button = (stage: Stage, says: string, seconds?: number) =>
  stage.click(`${CONTROLS} button:has-text("${says}")`, { ...press, seconds });

/** Has the camera on, and live if asked, before the film begins. */
async function on(page: Page, live = false) {
  await page.locator(`${CONTROLS} button:has-text("Turn on camera")`).click();
  await page.locator(`${LOOK} video`).waitFor();
  if (!live) return;
  await page.locator(`${CONTROLS} button:has-text("Go live")`).click();
  await settle(page);
  await page.locator(`${LOOK} :text-is("Live")`).waitFor();
  seeLive(page);
  await page.locator(`${ROOT} > p:has-text("The studio sees you live")`).waitFor();
}

interface Going extends Pick<Film, 'covers' | 'play'>, GoingLive {
  gone?: string[];
  arrange?: (page: Page) => Promise<void>;
}

const going = ({ covers, play, gone = [], arrange, ...world }: Going): Film => ({
  app: 'studio',
  covers,
  play,
  viewport: { width: 900, height: 620 },
  start: [640, 330],
  staging: { parts: [{ at: ROOT }], nudge: [4, 6] },
  open: async page => {
    await openGoingLive(page, world);
    await page.locator('main .aspect-video').evaluate(look => (look.parentElement!.dataset.film = 'live'));
    await page.addStyleTag({ content: LAYOUT });
    await arrange?.(page);
    await without(page, `${PAGE} > a`, `${PAGE} > header`, ...gone);
  }
});

export const area: Area = {
  films: {
    'go-live-camera': going({
      covers: ['go-live-camera'],
      gone: [SOURCE, DEVICES],
      play: async stage => {
        await stage.hold(0.4);
        await button(stage, 'Turn on camera');
        await stage.hold(1);
        await button(stage, 'Go live', 0.5);
        await stage.hold(0.4);
        await settle(stage.page);
        await stage.hold(2.2);
        seeLive(stage.page);
        await stage.hold(5);
      }
    }),
    'go-live-screen': going({
      covers: ['go-live-screen'],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(`${SOURCE} button:has-text("Screen")`, press);
        await stage.hold(0.6);
        await button(stage, 'Choose what to share', 0.5);
        await stage.hold(1);
        await button(stage, 'Go live', 0.6);
        await stage.hold(0.4);
        await settle(stage.page);
        await stage.hold(2.2);
      }
    }),
    'go-live-stop': going({
      covers: ['go-live-stop'],
      gone: [SOURCE, DEVICES],
      arrange: page => on(page, true),
      play: async stage => {
        await stage.hold(0.5);
        await button(stage, 'Stop');
        await stage.hold(1.1);
        await button(stage, 'Turn off', 0.6);
        await stage.hold(1);
      }
    }),
    'go-live-devices': going({
      covers: ['go-live-devices'],
      gone: [SOURCE, `${CONTROLS} > :last-child`],
      arrange: page => on(page),
      play: async stage => {
        await stage.hold(0.4);
        await choose(stage, '#go-live-camera', 'trees', 0.6);
        await stage.hold(1.1);
        await choose(stage, '#go-live-microphone', 'field', 0.6);
        await stage.hold(1);
      }
    }),
    'go-live-lost': going({
      covers: ['go-live-lost'],
      gone: [SOURCE, DEVICES],
      failing: 1,
      arrange: page => on(page),
      play: async stage => {
        await stage.hold(0.4);
        await button(stage, 'Go live');
        await stage.hold(0.4);
        await settle(stage.page);
        await stage.hold(3.2);
        await settle(stage.page);
        await stage.hold(2.2);
        seeLive(stage.page);
        // The network goes while it is live, and comes back.
        await stage.page.evaluate(() => globalThis.filmRelay!(false));
        await stage.hold(2);
        await stage.page.evaluate(() => globalThis.filmRelay!(true));
        await stage.hold(1.4);
      }
    }),
    'go-live-errors': going({
      covers: ['go-live-errors'],
      gone: [SOURCE, DEVICES],
      refusal: 'NotAllowedError',
      play: async stage => {
        await stage.hold(0.4);
        await button(stage, 'Turn on camera');
        await stage.hold(1.8);
        await stage.page.evaluate(() => (globalThis.filmRefusal = 'NotFoundError'));
        await stage.press();
        await stage.hold(1.6);
      }
    })
  }
};
