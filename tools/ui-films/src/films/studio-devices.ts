import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import { HILLTOP_PI, Site } from '../studio-infrastructure.ts';
import { answered, isolated, press } from '../isolated.ts';
import { DIALOG, marked, retype } from '../studio-parts.ts';
import { answer } from '../studio-world.ts';

const BROWSER = '019c843b-c153-7cfa-acdb-2141c785a047';
const CAPYBARA = '019ceb5d-c4fb-7553-b1a3-0f479d4f5aad';
const KESTREL = '019e03a0-3e25-728f-9ea3-3028edf2b5a5';
const ROW = 'main tr';
const button = (words: string) => `${marked('row')} button:text-is("${words}")`;

/** Few enough devices to read, with one of each kind first. */
async function fewDevices(page: Page) {
  const site = await Site.over(page);
  site.only('devices', BROWSER, HILLTOP_PI, CAPYBARA, KESTREL);
  return site;
}

type Shown = Pick<Film, 'covers' | 'start' | 'play'> & Partial<Parameters<typeof isolated>[0]>;

/** A film of one device's row, and the button of it that is pressed. */
const device = (name: string, pressed: string, film: Shown) =>
  isolated({
    path: '/devices',
    ready: ROW,
    world: async page => void (await fewDevices(page)),
    names: { row: [ROW, name], pressed: ['main td button', new RegExp(`^${pressed}$`, 'u')] },
    parts: [`${marked('row')} td:first-child > span`, `${marked('row')} ${marked('pressed')}`],
    viewport: { width: 560, height: 520 },
    ...film
  });

export const area: Area = {
  films: {
    'devices-filter-tabs': isolated({
      covers: ['devices-filter-tabs'],
      path: '/devices',
      ready: ROW,
      world: async page => void (await fewDevices(page)),
      names: { kinds: ['[data-slot="tabs-list"]', 'Browsers'] },
      parts: [marked('kinds'), 'main table'],
      viewport: { width: 560, height: 520 },
      start: [470, 60],
      play: async stage => {
        const tab = (words: string) => `${marked('kinds')} [data-slot="tabs-trigger"]:has-text("${words}")`;
        await stage.hold(0.4);
        for (const words of ['Agents', 'Cameras', 'Browsers', 'All']) {
          await stage.click(tab(words), { ...press, seconds: 0.5 });
          await stage.hold(0.8);
        }
        await stage.hold(0.5);
      }
    }),
    'devices-row-hover': isolated({
      covers: ['devices-row-hover', 'ui-list-item-hover'],
      path: '/devices',
      ready: ROW,
      world: async page => void (await fewDevices(page)),
      parts: ['main table'],
      viewport: { width: 760, height: 460 },
      start: [500, 240],
      play: async stage => {
        const name = (words: string) => `main td:has-text("${words}") a`;
        await stage.hold(0.4);
        await stage.move(await stage.at(name('Capybara'), 0.6, 0.7), 0.7);
        await stage.hold(0.6);
        await stage.move(await stage.at(name('hilltop'), 0.4, 0.7), 0.4);
        await stage.hold(0.6);
        // Narrower, as the window is made so: columns go as there is no longer room for them.
        const table = stage.page.locator('main [data-slot="tabs-content"] [data-slot="table-container"]');
        const wide = await table.evaluate(element => element.clientWidth);
        for (let i = 1; i <= 90; i++) {
          const p = i / 90;
          const width = wide - (wide - 400) * p * p * (3 - 2 * p);
          await table.evaluate((element, width) => {
            // What its columns go by is around it.
            if (element.parentElement) element.parentElement.style.width = `${width}px`;
          }, width);
          await stage.hold(1 / 60);
        }
        await stage.hold(1.2);
      }
    }),
    'devices-details': device('hilltop-enclosure-pi-1', 'Details', {
      covers: ['devices-details'],
      start: [260, 110],
      world: async page => (await fewDevices(page)).world.wait(`/devices/${HILLTOP_PI}/addresses`),
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(button('Details'), { ...press, seconds: 0.7 });
        await stage.hold(1);
        await answer(stage.page);
        await stage.move([470, 400], 0.6);
        await stage.hold(1.4);
      }
    }),
    'devices-edit': device('Firefox', 'Edit', {
      covers: ['devices-edit'],
      names: { row: [ROW, /Firefox|Office/u], pressed: ['main td button', /^Edit$/u] },
      start: [260, 110],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(button('Edit'), { ...press, seconds: 0.7 });
        await stage.hold(0.5);
        await retype(stage, `${DIALOG} input`, 'Office desktop', 0.06);
        await stage.hold(0.3);
        await answered(stage, `${DIALOG} button[type="submit"]`);
      }
    })
  }
};
