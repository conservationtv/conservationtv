import type { Page } from 'playwright';
import { originOf } from '../apps.ts';
import type { Area, Film } from '../film.ts';
import { ORGANISATION, openStudio } from '../studio.ts';
import { type Outputs, outputsOf, serveOutputs, TWITCH } from '../studio-outputs.ts';
import { DIALOG, isolate, ISOLATED, ELSEWHERE, SAID, SMALL, TITLE, without } from '../studio-parts.ts';
import { answer, MADE, madeId, reread } from '../studio-world.ts';

const CHANNELS = `${originOf('studio')}/organisations/${ORGANISATION}/channels`;
const row = (name: string) => `[data-slot="item"]:has-text("${name}")`;
const BUTTONS = 'div:has(> div > button:has-text("Connect Twitch"))';
const press = { across: 0.8, down: 0.75 };

interface Shown {
  /** The channels that aren't, and the button that isn't used. */
  away: string[];
  /** Room for what comes. */
  below?: number;
  /** How things are before the page opens. */
  before?: (own: Outputs) => void;
}

/** A film of the page's channels, and the buttons that add one, less what it has nothing to do with. */
const channels = (film: Pick<Film, 'covers' | 'play' | 'start'>, { away, below, before }: Shown): Film => ({
  ...film,
  app: 'studio',
  viewport: SMALL,
  staging: ISOLATED,
  open: async page => {
    const own = await serveOutputs(page);
    before?.(own);
    await openStudio(page, '/channels', row('Facebook Live'));
    await isolate(page, '*:has(> header h1)', { away: ['header:has(h1)', 'a:text-is("Overview")', ...away], below });
  }
});

/** Comes back from Twitch as the browser does, without the page being loaded again. */
const comeBack = (page: Page) =>
  page.evaluate(to => {
    history.pushState({}, '', to);
    dispatchEvent(new PopStateEvent('popstate', { state: {} }));
  }, `${CHANNELS}?connected=twitch`);

export const area: Area = {
  films: {
    'channels-arrive': {
      covers: ['channels-list'],
      app: 'studio',
      viewport: SMALL,
      start: [560, 350],
      staging: {
        sheetAll: true,
        parts: [
          { at: TITLE },
          { at: 'main [role="list"] > div[data-slot="item"]' },
          { at: 'main [data-slot="spinner"]' }
        ],
        sheet: 18,
        nudge: [6, 6]
      },
      open: async page => {
        const { world } = await serveOutputs(page);
        world.wait('/channels', '/outputs');
        await openStudio(page, '/channels', 'h1:text-is("Channels")');
        // An output's name goes to its page: what that is called is enough of it.
        await without(page, SAID, 'main header + div:has(button)', ...ELSEWHERE);
      },
      play: async stage => {
        await stage.hold(1.2);
        await answer(stage.page);
        await stage.hold(1);
        await stage.click(`${row('simulosanctuary')} a:has-text("Night watch")`, {
          across: 0.7,
          down: 0.8,
          seconds: 0.9
        });
        await stage.hold(1.5);
      }
    },
    'channel-connect-twitch': channels(
      {
        covers: ['channel-connect-twitch'],
        start: [470, 350],
        play: async stage => {
          const own = outputsOf(stage.page);
          await stage.hold(0.4);
          await stage.click('button:has-text("Connect Twitch")', { ...press, seconds: 0.8 });
          await stage.hold(0.9);
          await answer(stage.page);
          await stage.hold(0.2);
          own.channels = [
            ...own.channels,
            {
              id: madeId(9),
              kind: 'twitch',
              name: 'simulosanctuary',
              externalId: '361746170',
              externalLogin: 'simulosanctuary',
              createdAt: MADE
            }
          ];
          await comeBack(stage.page);
          await reread(stage.page, 'channels');
          await stage.hold(1.3);
          await stage.click('[role="alert"] button', { across: 0.8, down: 0.8, seconds: 0.7 });
          await stage.hold(1.2);
        }
      },
      {
        away: ['a:has-text("Add RTMP destination")', row('Facebook Live')],
        below: 160,
        before: own => {
          // Twitch is somewhere else: the page stays where it is while the film leaves for it.
          own.world.on('POST', /^\/channels\/twitch\/authorize$/u, () => ({ url: `${CHANNELS}#twitch` }));
          own.channels = own.channels.filter(channel => channel.id !== TWITCH);
        }
      }
    ),
    'channel-add-rtmp': channels(
      {
        covers: ['channel-add-rtmp'],
        start: [470, 350],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click('a:has-text("Add RTMP destination")', { ...press, seconds: 0.7 });
          await stage.hold(0.4);
          await stage.click(`${DIALOG} input[name="name"]`, { across: 0.5, down: 0.7, seconds: 0.45 });
          await stage.type('YouTube');
          await stage.click(`${DIALOG} input[name="url"]`, { across: 0.75, down: 0.7, seconds: 0.35 });
          await stage.type('rtmps://a.rtmp.youtube.com/live2', 0.03);
          await stage.click(`${DIALOG} input[name="key"]`, { across: 0.75, down: 0.7, seconds: 0.35 });
          await stage.type('example-key-0000', 0.03);
          await stage.hold(0.15);
          await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.5 });
          await stage.hold(0.7);
          await answer(stage.page);
          await stage.hold(1.4);
        }
      },
      { away: ['button:has-text("Connect Twitch")', row('simulosanctuary')], below: 94 }
    ),
    'channel-remove': channels(
      {
        covers: ['channel-remove'],
        start: [470, 350],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(`${row('Facebook Live')} button:text-is("Remove")`, { ...press, seconds: 0.8 });
          await stage.hold(0.9);
          await answer(stage.page);
          await stage.hold(1.4);
        }
      },
      { away: [BUTTONS] }
    ),
    'channel-live': {
      ...channels(
        {
          covers: ['channel-platform-live'],
          start: [470, 350],
          play: async stage => {
            const { viewers } = outputsOf(stage.page);
            await stage.hold(1.2);
            for (const count of [3, 41, 128]) {
              viewers.set(TWITCH, count);
              await reread(stage.page, 'channels');
              await stage.hold(1.1);
            }
          }
        },
        { away: [BUTTONS, row('Facebook Live')], before: ({ viewers }) => viewers.set(TWITCH, null) }
      ),
      staging: { ...ISOLATED, noPointer: true }
    }
  }
};
