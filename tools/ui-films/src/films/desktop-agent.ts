import type { Area } from '../film.ts';
import { originOf } from '../apps.ts';
import { NOW } from '../stage.ts';
import { installTauri, setView } from '../tauri.ts';

export const area: Area = {
  films: {
    'agent-sign-in': {
      covers: [
        'agent-launch-brushed-logo',
        'agent-log-in',
        'agent-device-code',
        'agent-setup-progress',
        'agent-status-loading-to-running'
      ],
      app: 'agent',
      viewport: { width: 330, height: 520 },
      start: [250, 470],
      staging: { parts: [{ at: 'body', as: 'page' }], closest: 3.6, nudge: [15, 7] },
      open: async page => {
        await page.addInitScript(installTauri, { screen: 'signedOut', environment: null, error: null });
        // Loaded with its clock stopped, so the logo's first stroke is still to come.
        // The part of it that the browser animates by itself is held from the start too, for the stage to move on.
        await page.addInitScript(() => {
          const held = new WeakSet<Animation>();
          Object.assign(globalThis, { filmHeld: held });
          const animate = Element.prototype.animate;
          Element.prototype.animate = function (...args) {
            const animation = animate.apply(this, args);
            animation.pause();
            animation.currentTime = 0;
            // Motion then says when it began, which would set it going again.
            Object.defineProperty(animation, 'startTime', { get: () => null, set: () => undefined });
            held.add(animation);
            return animation;
          };
        });
        await page.clock.pauseAt(new Date(NOW.getTime() + 1000));
        await page.goto(`${originOf('agent')}/`, { waitUntil: 'commit' });
        await page.locator('main svg').waitFor({ state: 'attached' });
        await page.evaluate(() => document.fonts.load('600 24px "Figtree Variable"'));
      },
      play: async stage => {
        const { page } = stage;
        const agent = {
          screen: 'agent',
          name: 'Hide connector',
          status: 'loading',
          detail: null,
          obs: null,
          service: false
        };
        // The command answers when the film says, as a request to the studio would.
        await page.evaluate(() => {
          globalThis.filmInvoke = () => new Promise(resolve => (globalThis.filmAnswer = resolve));
        });
        await stage.hold(1.5);
        await stage.move(await stage.at('[data-slot="button"]'), 0.6);
        await stage.hold(0.2);
        await stage.press();
        await stage.hold(0.2);
        await stage.hold(0.35);
        await setView(page, { screen: 'code', code: 'K7QWP3XM', environment: null });
        await page.evaluate(() => globalThis.filmAnswer?.(null));
        await stage.hold(0.2);
        await stage.move([262, 474], 0.5);
        await stage.hold(0.8);
        for (const [text, seconds] of [
          ['Signing in…', 0.6],
          ['Finding networks…', 0.6],
          ['Setting up Hide connector…', 0.8]
        ] as const) {
          await setView(page, { screen: 'working', text });
          await stage.hold(seconds);
        }
        await setView(page, agent);
        await stage.hold(1.5);
        await setView(page, { ...agent, status: 'running' });
        await stage.hold(0.1);
        await stage.hold(0.9);
      }
    }
  }
};
