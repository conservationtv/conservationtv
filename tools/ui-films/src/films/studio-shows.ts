import type { Area } from '../film.ts';
import { openStudio, SHOW } from '../studio.ts';

export const area: Area = {
  films: {
    'slot-drag': {
      covers: ['layout-slot-drag'],
      app: 'studio',
      viewport: { width: 1440, height: 900 },
      start: [1010, 470],
      staging: {
        parts: [{ at: '[aria-label="What is on screen, by slot"] [data-drop-kind="slot"]' }, { at: '.lineup-ghost' }],
        sheet: 18,
        closest: 3.7,
        nudge: [22, 20]
      },
      open: async page => {
        // The studio shows a swap at once and keeps it when the API answers, which this world's doesn't.
        await page.route(/lineup\/swap|swap/u, () => new Promise(() => undefined));
        await openStudio(page, `/shows/${SHOW}`, '[aria-label="What is on screen, by slot"]');
      },
      play: async stage => {
        const slot = (index: number) => `[aria-label^="Slot ${index}:"]`;
        await stage.hold(0.3);
        await stage.move(await stage.at(slot(1), 0.55, 0.55), 0.6);
        await stage.hold(0.15);
        await stage.grab();
        await stage.hold(0.12);
        await stage.move(await stage.at(slot(4), 0.45, 0.5), 1);
        await stage.hold(0.45);
        await stage.up();
        await stage.hold(1.1);
      }
    }
  }
};
