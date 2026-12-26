import type { Area } from '../film.ts';
import { openStudio } from '../studio.ts';

export const area: Area = {
  films: {
    'new-menu': {
      covers: ['overview-new-menu'],
      app: 'studio',
      viewport: { width: 1440, height: 900 },
      start: [1010, 420],
      staging: {
        parts: [{ at: '[data-film="trigger"]' }, { at: '[data-slot="dropdown-menu-content"]' }],
        nudge: [12, 5]
      },
      open: async page => {
        await openStudio(page, '', '[data-slot="dropdown-menu-trigger"]:has-text("New")');
        await page
          .locator('[data-slot="dropdown-menu-trigger"]:has-text("New")')
          .first()
          .evaluate(element => (element.dataset.film = 'trigger'));
      },
      play: async stage => {
        const trigger = '[data-film="trigger"]';
        const item = (name: string) => `[data-slot="dropdown-menu-item"]:has-text("${name}")`;
        stage.aim([1277, 88], 4.2);
        stage.aim([1213, 250], 2.45, 0.7);
        await stage.hold(0.3);
        await stage.move(await stage.at(trigger), 0.7);
        await stage.hold(0.2);
        await stage.press();
        await stage.hold(0.65);
        await stage.move(await stage.at(item('Camera'), 0.6), 0.35);
        await stage.move(await stage.at(item('Gateway'), 0.55), 0.9);
        await stage.move(await stage.at(item('Show'), 0.5), 0.5);
        await stage.hold(0.3);
        await stage.page.keyboard.press('Escape');
        await stage.hold(0.6);
      }
    }
  }
};
