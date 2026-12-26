import type { Area } from '../film.ts';
import { choose } from '../studio-parts.ts';
import { armed, changes, desk, showsOf, STREAMS, takes, type Shows } from '../studio-shows.ts';
import { reread } from '../studio-world.ts';

const SOUND = 'div:has(> [data-vignette-stack]) > button';
const button = (label: string) => `aside button:text-is("${label}")`;
const press = { across: 0.8, down: 0.75 };

const bare = ({ show }: Shows) => (show.layers = []);

export const area: Area = {
  films: {
    'takeover-arm': desk({
      covers: ['takeover-arm'],
      controls: ['takeover'],
      pictures: true,
      below: 240,
      start: [520, 280],
      before: bare,
      play: async stage => {
        await stage.page.evaluate(() => void (globalThis.filmPictureIn = 900));
        await stage.hold(0.4);
        await choose(stage, 'aside select[aria-labelledby]', STREAMS.phone, 0.7);
        await takes(stage, 0.3);
        await stage.hold(2.2);
      }
    }),
    'takeover-go': desk({
      covers: ['takeover-go'],
      controls: ['takeover'],
      width: 440,
      gone: [SOUND],
      start: [740, 440],
      before: armed(false),
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(button('Take over'), { ...press, seconds: 0.7 });
        await takes(stage, 0.35);
        await stage.hold(1.5);
      }
    }),
    'takeover-end': desk({
      covers: ['takeover-end'],
      controls: ['takeover'],
      width: 440,
      gone: [SOUND],
      start: [740, 440],
      before: armed(true),
      play: async stage => {
        await stage.page.evaluate(() => void (globalThis.filmPictureIn = 350));
        await stage.hold(0.5);
        await stage.click(button('End takeover'), { ...press, seconds: 0.7 });
        await takes(stage, 0.35);
        await stage.hold(1.8);
      }
    }),
    'takeover-disarm': desk({
      covers: ['takeover-disarm'],
      controls: ['takeover'],
      pictures: true,
      start: [470, 440],
      before: armed(false),
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(button('Disarm'), { ...press, seconds: 0.7 });
        await takes(stage, 0.3);
        await stage.hold(1.3);
      }
    }),
    'live-source-prompt': desk({
      covers: ['live-source-prompt'],
      controls: ['prompt', 'takeover'],
      width: 440,
      gone: [SOUND],
      below: 220,
      start: [730, 400],
      before: ({ show, live }) => {
        show.layers = [];
        live.delete(STREAMS.phone);
      },
      play: async stage => {
        await stage.hold(0.6);
        showsOf(stage.page).live.add(STREAMS.phone);
        await reread(stage.page, 'streams');
        await stage.hold(1);
        await stage.click('aside [data-slot="item"] button:text-is("Preview")', { ...press, seconds: 0.6 });
        await takes(stage, 0.3);
        await stage.hold(0.8);
        await stage.click(button('Take over'), { ...press, seconds: 0.7 });
        await takes(stage, 0.3);
        await stage.hold(1.4);
      }
    }),
    'live-source-goes-on': desk({
      covers: ['live-source-prompt'],
      controls: ['prompt', 'takeover'],
      width: 440,
      gone: [SOUND],
      below: 220,
      start: [730, 400],
      before: ({ show, live }) => {
        show.layers = [];
        live.delete(STREAMS.phone);
      },
      play: async stage => {
        await stage.hold(0.6);
        showsOf(stage.page).live.add(STREAMS.phone);
        await reread(stage.page, 'streams');
        await stage.hold(0.8);
        await stage.click('aside [data-slot="item"] button:text-is("Take over")', { ...press, seconds: 0.6 });
        await takes(stage, 0.3);
        await stage.hold(1.6);
      }
    }),
    'stage-first-picture': desk({
      covers: ['stage-first-picture'],
      controls: [],
      width: 560,
      status: true,
      gone: [SOUND],
      start: [400, 300],
      noPointer: true,
      before: shows => Object.assign(shows, { held: true }),
      play: async stage => {
        await stage.page.evaluate(() => {
          globalThis.filmPictureIn = 800;
          globalThis.filmPictureStep = 260;
        });
        await stage.hold(0.8);
        await changes(stage, shows => (shows.held = false));
        await stage.hold(3.4);
      }
    }),
    'stage-sound': desk({
      covers: ['stage-sound'],
      controls: [],
      width: 440,
      start: [430, 340],
      before: bare,
      play: async stage => {
        const sound = 'div:has(> [data-vignette-stack]) > button';
        await stage.hold(0.4);
        await stage.click(sound, { ...press, seconds: 0.7 });
        await stage.hold(1.3);
        await stage.press();
        await stage.hold(1);
      }
    }),
    'stage-remote-change': desk({
      covers: ['stage-remote-change'],
      controls: ['layout', 'map', 'lineup'],
      width: 440,
      tall: 620,
      gone: [SOUND],
      away: ['button:has-text("Add a stream")'],
      start: [400, 300],
      noPointer: true,
      before: ({ show }) => {
        show.lineup = show.lineup.slice(0, 5);
        show.layers = [];
      },
      play: async stage => {
        showsOf(stage.page).world.wait(`/shows/${showsOf(stage.page).show.id}`);
        await stage.hold(0.9);
        await changes(stage, ({ show }) => {
          const [first, , third] = show.lineup;
          [first.position, third.position] = [third.position, first.position];
          show.lineup = [third, show.lineup[1], first, ...show.lineup.slice(3)];
          show.slots = 3;
        });
        await stage.hold(0.6);
        await showsOf(stage.page).world.answer();
        await stage.hold(1.9);
      }
    })
  }
};
