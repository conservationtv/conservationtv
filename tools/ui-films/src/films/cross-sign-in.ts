import type { Frame } from 'playwright';
import type { Area, Film } from '../film.ts';
import { originOf } from '../apps.ts';
import { holdBack, letGo } from '../answers.ts';
import { inside, openBeside, openWindow } from '../beside.ts';
import type { Stage } from '../stage.ts';
import { setView, startOn, type JsonFields } from '../tauri.ts';

// The desktop agent signed in through the browser: its window beside the studio's page.

const CODE = 'K7QWP3XM';
const WINDOWS = {
  app: { at: [0, 60], width: 330, height: 520 },
  studio: { at: [340, 0], width: 440, height: 640 }
} satisfies Parameters<typeof openBeside>[1];
const CARD = '[data-slot="card"]';
const LOW = { across: 0.85, down: 0.78 };

/** The desktop agent's window in a stage's page. */
const agent = (stage: Stage): Frame => stage.page.frame('app')!;

const film = ({ covers, play }: Pick<Film, 'covers' | 'play'>): Film => ({
  covers,
  app: 'agent',
  beside: 'studio',
  viewport: { width: 780, height: 640 },
  start: [262, 540],
  staging: {
    parts: [
      { at: 'body', as: 'card', in: 'app' },
      { at: CARD, as: 'card', in: 'studio' }
    ],
    nudge: [3, 8]
  },
  open: async page => {
    await startOn(page, 'agent', { screen: 'signedOut', environment: null, error: null });
    const { app, studio } = await openBeside(page, WINDOWS);
    await page.route(/\/device(\?|$)/u, route =>
      route.request().resourceType() === 'document' ? route.fallback() : route.fulfill({ json: { status: 'pending' } })
    );
    await holdBack(page, 'answer', 'POST', /\/device\/(approve|deny)$/u, () => ({ success: true }));
    await openWindow(app, `${originOf('agent')}/`, 'main svg');
    // Its page is there from the start, and shown once the app opens it.
    await openWindow(studio, `${originOf('studio')}/device?user_code=${CODE}`, 'button:has-text("Approve")');
    await studio.evaluate(() => (document.body.style.visibility = 'hidden'));
    await page.waitForTimeout(3000);
  },
  play
});

/** The app logs in, and the browser opens on its code. */
async function logIn(stage: Stage) {
  await stage.hold(0.4);
  await stage.click(inside('app', '[data-slot="button"]:has-text("Log in")'), LOW);
  await stage.hold(0.3);
  await setView(agent(stage), { screen: 'code', code: CODE, environment: null });
  await stage.hold(0.3);
  await stage.page.frame('studio')!.evaluate(() => (document.body.style.visibility = ''));
  await stage.hold(0.8);
}

export const area: Area = {
  films: {
    'agent-and-studio-sign-in': film({
      covers: ['cross-agent-sign-in'],
      play: async stage => {
        await logIn(stage);
        await stage.click(inside('studio', 'button:has-text("Approve")'), { ...LOW, seconds: 0.9 });
        await stage.hold(0.5);
        await letGo(stage.page, 'answer');
        await stage.hold(1);
        const ready: JsonFields = {
          screen: 'agent',
          name: 'Hide connector',
          status: 'loading',
          detail: null,
          obs: null,
          service: false
        };
        for (const [text, seconds] of [
          ['Signing in…', 0.6],
          ['Finding networks…', 0.6],
          ['Setting up Hide connector…', 0.8]
        ] as const) {
          await setView(agent(stage), { screen: 'working', text });
          await stage.hold(seconds);
        }
        await setView(agent(stage), ready);
        await stage.hold(1.2);
        await setView(agent(stage), { ...ready, status: 'idle' });
        await stage.hold(1.2);
      }
    }),
    'agent-and-studio-denied': film({
      covers: ['cross-agent-sign-in-denied'],
      play: async stage => {
        await logIn(stage);
        await stage.click(inside('studio', 'button:has-text("Deny")'), { ...LOW, seconds: 0.9 });
        await stage.hold(0.5);
        await letGo(stage.page, 'answer');
        await stage.hold(1);
        await setView(agent(stage), {
          screen: 'signedOut',
          environment: null,
          error: 'The code was denied in the browser'
        });
        await stage.hold(1.8);
      }
    })
  }
};
