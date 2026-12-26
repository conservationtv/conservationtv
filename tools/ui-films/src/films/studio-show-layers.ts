import type { Area } from '../film.ts';
import { ALERT, DIALOG, MENU, retype } from '../studio-parts.ts';
import { banner, CLOCK, desk, takes } from '../studio-shows.ts';

const layer = (name: string) => `aside li:has([aria-label="Show ${name}"])`;
const menu = (name: string) => `[aria-label="${name} options"]`;
const item = (name: string) => `${MENU} [data-slot="dropdown-menu-item"]:has-text("${name}")`;
const ADD = 'aside button:has-text("Add layer")';
/** The stage's own button, for films that don't use it. */
const SOUND = 'div:has(> [data-vignette-stack]) > button';
const press = { across: 0.8, down: 0.72 };

interface Listed {
  id: string;
}

export const area: Area = {
  films: {
    'layer-add-menu': desk({
      covers: ['layer-add-menu'],
      controls: ['layers'],
      below: 130,
      start: [500, 330],
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(ADD, { ...press, seconds: 0.7 });
        await stage.hold(0.7);
        for (const name of ['Vignette stream', 'Web page', 'Clock'])
          await stage.move(await stage.at(item(name), 0.75, 0.6), 0.35);
        await stage.hold(0.2);
        await stage.press();
        await stage.hold(1.3);
      }
    }),
    'layer-add-clock': desk({
      covers: ['layer-add-clock', 'layer-clock-ticking'],
      controls: ['layers'],
      width: 440,
      gone: [SOUND],
      start: [800, 340],
      before: ({ show }) => Object.assign(show, { layers: [], slots: 1 }),
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(ADD, { ...press, seconds: 0.6 });
        await stage.hold(0.5);
        await stage.click(item('Clock'), { across: 0.7, down: 0.6, seconds: 0.35 });
        await stage.hold(0.5);
        await retype(stage, `${DIALOG} input >> nth=1`, 'Europe/London', 0.06);
        await stage.hold(0.3);
        await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.5 });
        await takes(stage, 0.45);
        await stage.page.evaluate(() => void (globalThis.filmZone = 'Europe/London'));
        await stage.hold(3.2);
      }
    }),
    'layer-add-web': desk({
      covers: ['layer-add-web'],
      controls: ['layers'],
      width: 440,
      gone: [SOUND],
      start: [800, 340],
      before: ({ show }) => (show.layers = []),
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(ADD, { ...press, seconds: 0.6 });
        await stage.hold(0.5);
        await stage.click(item('Web page'), { across: 0.7, down: 0.6, seconds: 0.35 });
        await stage.hold(0.5);
        await retype(stage, `${DIALOG} input >> nth=0`, 'Feeding time', 0.06);
        await stage.click(`${DIALOG} input >> nth=1`, { seconds: 0.4 });
        await stage.type('https://overlays.example/feeding', 0.03);
        await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.5 });
        await takes(stage, 0.45);
        await stage.hold(1.6);
      }
    }),
    'layer-add-stream': desk({
      covers: ['layer-add-stream'],
      controls: ['layers'],
      width: 440,
      gone: [SOUND],
      start: [800, 340],
      before: ({ show }) => (show.layers = []),
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(ADD, { ...press, seconds: 0.6 });
        await stage.hold(0.5);
        await stage.click(item('Vignette stream'), { across: 0.7, down: 0.6, seconds: 0.35 });
        await stage.hold(0.5);
        await retype(stage, `${DIALOG} input >> nth=0`, 'Feeding time', 0.06);
        await stage.click(`${DIALOG} input >> nth=1`, { seconds: 0.4 });
        await stage.type('wss://overlays.example/feeding', 0.03);
        await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.5 });
        await takes(stage, 0.45);
        await stage.hold(1.6);
      }
    }),
    'layer-toggle': desk({
      covers: ['layer-toggle'],
      controls: ['layers'],
      width: 440,
      gone: [SOUND],
      away: [ADD],
      start: [790, 330],
      before: banner,
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Show Feeding time"]', { across: 0.6, down: 0.7, seconds: 0.7 });
        await takes(stage);
        await stage.hold(1.1);
        await stage.press();
        await takes(stage);
        await stage.hold(1.3);
      }
    }),
    'layer-reorder-drag': desk({
      covers: ['layer-reorder-drag'],
      controls: ['layers'],
      away: [ADD],
      start: [440, 330],
      before: shows => {
        banner(shows);
        shows.show.layers.push({
          ...shows.show.layers[0],
          id: 'c10c0000-0000-7000-8000-000000000001',
          name: 'Local time'
        });
      },
      play: async stage => {
        const grip = (name: string) => `${layer(name)} > span:first-child`;
        await stage.hold(0.4);
        await stage.move(await stage.at(grip('Local time')), 0.6);
        await stage.hold(0.15);
        await stage.grab();
        await stage.hold(0.15);
        const [x, y] = await stage.at(grip('Clock'));
        await stage.move([x + 3, y + 3], 1.1);
        await stage.hold(0.35);
        await stage.up();
        await takes(stage, 0.4);
        await stage.hold(1);
      }
    }),
    'layer-menu-move': desk({
      covers: ['layer-menu-move'],
      controls: ['layers'],
      away: [ADD],
      below: 110,
      start: [470, 380],
      before: banner,
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(menu('Clock'), { across: 0.6, down: 0.7, seconds: 0.6 });
        await stage.hold(0.7);
        await stage.click(item('Move up'), { across: 0.7, down: 0.6, seconds: 0.45 });
        await takes(stage);
        await stage.hold(1.3);
      }
    }),
    'layer-remove': desk({
      covers: ['layer-remove'],
      controls: ['layers'],
      width: 440,
      gone: [SOUND],
      away: [ADD],
      start: [790, 380],
      before: shows => {
        banner(shows);
        shows.show.layers = shows.show.layers.filter(({ id }: Listed) => id !== CLOCK);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(menu('Feeding time'), { across: 0.6, down: 0.7, seconds: 0.6 });
        await stage.hold(0.6);
        await stage.click(item('Remove'), { across: 0.7, down: 0.6, seconds: 0.45 });
        await stage.hold(0.8);
        await stage.click(`${ALERT} button:has-text("Remove")`, { ...press, seconds: 0.6 });
        await takes(stage);
        await stage.hold(1.4);
      }
    })
  }
};
