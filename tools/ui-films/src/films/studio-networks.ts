import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import { HILLTOP, HILLTOP_PI, Site } from '../studio-infrastructure.ts';
import { answered, isolated, press, until } from '../isolated.ts';
import { ALERT, DIALOG, marked, retype } from '../studio-parts.ts';
import { answer, MADE, madeId } from '../studio-world.ts';

const ROW = '[data-slot="item"]';
const CONTENT = `${marked('row')} [data-slot="item-content"]`;
const button = (words: string) => `button:text-is("${words}")`;

type Shown = Pick<Film, 'covers' | 'start' | 'play'> & Partial<Parameters<typeof isolated>[0]>;

/** A film of the networks page: of its `row`, one network's. */
const networks = (film: Shown) =>
  isolated({
    path: '/networks',
    ready: ROW,
    world: async page => void (await Site.over(page)),
    names: { row: [ROW, 'Hilltop Enclosure'] },
    parts: [CONTENT],
    ...film
  });

export const area: Area = {
  films: {
    'infrastructure-tabs': isolated({
      covers: ['infrastructure-tabs'],
      path: '/agents',
      ready: ROW,
      world: async page => void (await Site.over(page)),
      parts: ['[data-slot="tabs-list"]', 'main div:has(> h1)'],
      viewport: { width: 480, height: 520 },
      start: [330, 130],
      play: async stage => {
        const tab = (words: string) => `[data-slot="tabs-trigger"]:has-text("${words}")`;
        await stage.hold(0.4);
        for (const [words, held] of [
          ['Gateways', 1],
          ['Networks', 1.5]
        ] as const) {
          await stage.click(tab(words), { ...press, seconds: 0.7 });
          await stage.page.waitForTimeout(400);
          await stage.hold(held);
        }
      }
    }),
    'infrastructure-health-label': healthLabel(),
    'networks-add': networks({
      covers: ['networks-add'],
      names: { add: ['main a', 'Add network'], row: [ROW, 'Otter river'] },
      parts: [marked('add'), CONTENT],
      viewport: { width: 640, height: 460 },
      start: [420, 130],
      // One network is there already, so the new one comes to be where the dialog was.
      world: async page => (await Site.over(page)).only('networks', HILLTOP),
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(marked('add'), { ...press, seconds: 0.7 });
        await stage.hold(0.5);
        await stage.click(`${DIALOG} input`, { across: 0.75, down: 0.7, seconds: 0.5 });
        await stage.type('Otter river', 0.06);
        await stage.hold(0.3);
        await answered(stage, `${DIALOG} button[type="submit"]`, { held: 1.5 });
      }
    }),
    'networks-active-agent': networks({
      covers: ['networks-active-agent'],
      parts: [`${marked('row')} [data-slot="item-title"]`, `${marked('row')} [data-slot="item-footer"] > *`],
      start: [330, 130],
      world: async page => {
        const site = await Site.over(page);
        const pi = site.find('agents', HILLTOP_PI);
        site.add('agents', {
          ...pi,
          id: madeId(1),
          active: false,
          device: { ...pi.device, name: 'hilltop-enclosure-pi-2' }
        });
      },
      play: async stage => {
        const select = `${marked('row')} select`;
        await stage.hold(0.4);
        await stage.move(await stage.at(select, 0.85, 0.8), 0.7);
        await stage.hold(0.3);
        // The list it opens is the system's own, which no page can show: the choice made in it is seen.
        await stage.page.locator(select).selectOption({ label: 'hilltop-enclosure-pi-2' });
        await stage.hold(0.8);
        await answer(stage.page);
        await stage.hold(1.4);
      }
    }),
    'networks-rename': networks({
      covers: ['networks-rename'],
      names: { row: [ROW, 'Hilltop'], rename: ['[data-slot="item"] button', /^Rename$/u] },
      parts: [CONTENT, `${marked('row')} ${marked('rename')}`],
      start: [330, 130],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(`${marked('row')} ${button('Rename')}`, { ...press, seconds: 0.7 });
        await stage.hold(0.5);
        await retype(stage, `${DIALOG} input`, 'Hilltop aviary', 0.06);
        await stage.hold(0.3);
        await answered(stage, `${DIALOG} button[type="submit"]`);
      }
    }),
    'networks-delete': networks({
      covers: ['networks-delete'],
      // The one under it closes up the gap.
      names: {
        row: [ROW, 'Old barn'],
        next: [ROW, 'Riverside'],
        delete: ['[data-slot="item"] button', /^Delete$/u]
      },
      parts: [CONTENT, `${marked('next')} [data-slot="item-content"]`, marked('delete')],
      viewport: { width: 640, height: 620 },
      start: [330, 110],
      world: async page => {
        const site = await Site.over(page);
        site.list('networks').shift();
        site.list('networks').unshift({ id: madeId(1), name: 'Old barn', createdAt: MADE, activeAgent: null });
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(`${marked('row')} ${button('Delete')}`, { ...press, seconds: 0.7 });
        await stage.hold(0.6);
        await answered(stage, `${ALERT} ${button('Delete')}`);
      }
    }),
    'networks-count-links': networks({
      covers: ['networks-count-links'],
      parts: [CONTENT, marked('list'), `${marked('listed')} [data-slot="item-content"]`],
      names: { row: [ROW, '1 gateway'], list: ['main h1', 'Agents'], listed: [ROW, 'Priority'] },
      world: async page => (await Site.over(page)).only('networks', HILLTOP),
      top: null,
      start: [330, 300],
      play: async stage => {
        const count = (words: string) => `${marked('row')} a:has-text("${words}")`;
        await stage.hold(0.4);
        await stage.move(await stage.at(count('gateway'), 0.8, 0.7), 0.6);
        await stage.hold(0.35);
        await stage.move(await stage.at(count('camera'), 0.8, 0.7), 0.4);
        await stage.hold(0.35);
        await stage.move(await stage.at(count('agent'), 0.8, 0.7), 0.35);
        await stage.hold(0.35);
        await stage.press();
        await stage.page.waitForTimeout(500);
        await stage.hold(0.5);
        await stage.move([330, 380], 0.6);
        await stage.hold(1.1);
      }
    })
  }
};

/** An agent that stops working, and works again: its row in the list says so. */
function healthLabel(): Film {
  // A film's two takes record at once, each with a site of its own.
  const sites = new WeakMap<Page, Site>();
  const turns = (page: Page, status: string, reasons: string[] = []) => {
    const site = sites.get(page);
    site?.judge(`device:${HILLTOP_PI}`, status, reasons);
    site?.tell();
  };
  return isolated({
    covers: ['infrastructure-health-label'],
    path: '/agents',
    ready: ROW,
    world: async page => {
      sites.set(page, await Site.over(page));
    },
    names: { row: [ROW, 'hilltop-enclosure-pi-1'] },
    parts: [CONTENT, `${marked('row')} [data-slot="item-actions"] > span`],
    start: [420, 110],
    play: async stage => {
      const health = `${marked('row')} [data-slot="item-actions"] > span`;
      await stage.hold(0.9);
      // Told, it asks again in its own time: the film goes on until it says so.
      for (const [status, words, held] of [
        ['failing', 'Failing', 1.5],
        ['healthy', 'Healthy', 1.3]
      ] as const) {
        turns(stage.page, status, ['It has stopped answering.']);
        await until(stage, `${health}:has-text("${words}")`);
        await stage.hold(held);
      }
    }
  });
}
