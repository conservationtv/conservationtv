import type { Area } from '../film.ts';
import type { Stage } from '../stage.ts';
import { choose, POPOVER, SELECT } from '../studio-parts.ts';
import { changes, desk, STREAMS, takes, type Shows } from '../studio-shows.ts';
import { reread } from '../studio-world.ts';

/* oxlint-disable typescript/no-explicit-any -- the API's own shapes, which the app holds them to as it reads them. */
type Json = any;

const slot = (n: number) => `[aria-label^="Slot ${n}:"]`;
const row = (name: string) => `[aria-label="Lineup"] > li:has([aria-label^="Sound of ${name}"])`;
const code = (name: string) => `${row(name)} .lineup-handle`;
const SOUND = 'div:has(> [data-vignette-stack]) > button';
const GHOST = { at: '.lineup-ghost' };
const press = { across: 0.8, down: 0.72 };

/** The lineup's first few, with no clock over them. */
const first = (count: number, slots: number) => (shows: Shows) => {
  const { show } = shows;
  show.lineup = show.lineup.slice(0, count);
  Object.assign(show, { layers: [], slots });
};

/** Drags a level's thumb to a place along it. */
const slide = async (stage: Stage, to: number) => {
  await stage.move(await stage.at(`${POPOVER} [data-slot="slider-thumb"]`), 0.5);
  await stage.hold(0.15);
  await stage.down();
  await stage.move(await stage.at(`${POPOVER} [data-slot="slider"]`, to, 0.5), 0.9);
  await stage.hold(0.2);
  await stage.up();
};

export const area: Area = {
  films: {
    'layout-switch': desk({
      covers: ['layout-switch', 'getstarted-layout-pick'],
      controls: ['layout', 'map', 'lineup'],
      width: 440,
      tall: 680,
      gone: [SOUND],
      away: ['button:has-text("Add a stream")'],
      start: [770, 330],
      before: first(5, 2),
      play: async stage => {
        await stage.page.evaluate(() => void (globalThis.filmPictureIn = 550));
        await stage.hold(0.4);
        await stage.click('aside [aria-label="Layout"]', { ...press, seconds: 0.7 });
        await stage.hold(0.6);
        await stage.click(`${SELECT} [data-slot="select-item"]:has-text("4 cam")`, {
          across: 0.6,
          down: 0.6,
          seconds: 0.6
        });
        await takes(stage, 0.35);
        await stage.hold(2);
      }
    }),
    'layout-slot-press-swap': desk({
      covers: ['layout-slot-press-swap'],
      controls: ['map'],
      width: 440,
      gone: [SOUND],
      start: [740, 420],
      before: first(4, 4),
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(slot(1), { across: 0.72, down: 0.7, seconds: 0.7 });
        await stage.hold(0.9);
        await stage.move(await stage.at(slot(2), 0.7, 0.7), 0.5);
        await stage.move(await stage.at(slot(4), 0.7, 0.65), 0.5);
        await stage.hold(0.3);
        await stage.press();
        await takes(stage, 0.3);
        await stage.hold(1.3);
      }
    }),
    'layout-reach-warning': desk({
      covers: ['layout-reach-warning'],
      controls: ['map', 'lineup'],
      away: ['button:has-text("Add a stream")'],
      tall: 560,
      below: 30,
      start: [430, 300],
      noPointer: true,
      before: first(4, 4),
      play: async stage => {
        await stage.hold(0.8);
        await changes(stage, ({ show }) => {
          show.unreachable[0].streamIds = [STREAMS.badger];
          show.unreachable[0].inputGatewayId = '019e020c-313c-7846-a812-ef6b1d68dbc0';
        });
        await reread(stage.page, 'shows');
        await stage.hold(2.4);
      }
    }),
    'lineup-select-swap': desk({
      covers: ['lineup-select-swap'],
      controls: ['map', 'lineup'],
      width: 440,
      gone: [SOUND],
      away: ['button:has-text("Add a stream")'],
      start: [760, 330],
      before: first(4, 4),
      play: async stage => {
        await stage.hold(0.4);
        await choose(stage, '[aria-label="Position 1"]', STREAMS.kestrel, 0.7);
        await takes(stage, 0.3);
        await stage.hold(1.6);
      }
    }),
    'lineup-row-drag': desk({
      covers: ['lineup-row-drag'],
      controls: ['map', 'lineup'],
      width: 440,
      tall: 620,
      parts: [GHOST],
      gone: [SOUND],
      away: ['button:has-text("Add a stream")'],
      start: [760, 500],
      before: first(5, 4),
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(code('Capybara east'), 0.5, 0.7), 0.7);
        await stage.hold(0.15);
        await stage.grab();
        await stage.hold(0.12);
        await stage.move(await stage.at(row('Kestrel close-up'), 0.4, 0.6), 0.6);
        await stage.move(await stage.at(slot(2), 0.5, 0.65), 0.8);
        await stage.hold(0.4);
        await stage.up();
        await takes(stage, 0.4);
        await stage.hold(1.4);
      }
    }),
    'lineup-remove': desk({
      covers: ['lineup-remove'],
      controls: ['map', 'lineup'],
      tall: 640,
      below: 30,
      start: [560, 500],
      before: first(5, 4),
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Take Badger overhead out of the lineup"]', {
          across: 0.6,
          down: 0.7,
          seconds: 0.7
        });
        await takes(stage, 0.4);
        await stage.hold(0.6);
        await stage.click('aside button:has-text("Add a stream")', { ...press, seconds: 0.8 });
        await stage.hold(1.4);
      }
    }),
    'lineup-add-stream': desk({
      covers: ['lineup-add-stream'],
      controls: ['map', 'lineup'],
      tall: 680,
      below: 110,
      start: [560, 440],
      before: shows => {
        first(3, 4)(shows);
        const reasons = [
          [STREAMS.feeding, 'Feeding station close-up', 'FEED', 'ready'],
          [STREAMS.phone, 'Field phone', null, 'live'],
          [STREAMS.flamingo, 'Flamingo cam', 'FLAM', 'locked'],
          [STREAMS.capybara, 'Capybara east', 'CAPY', 'undelivered']
        ];
        shows.show.addable = reasons.map(([streamId, name, code, state]) => ({
          streamId,
          name,
          code,
          state,
          source: code ? 'camera' : 'pushed'
        }));
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.click('aside button:has-text("Add a stream")', { ...press, seconds: 0.7 });
        await stage.hold(0.7);
        await stage.move(await stage.at(`${POPOVER} button:has-text("Field phone")`, 0.55, 0.6), 0.4);
        await stage.click(`${POPOVER} button:has-text("Feeding station")`, { across: 0.8, down: 0.65, seconds: 0.35 });
        await takes(stage, 0.4);
        // It is read again as the show's stage is composed again, and there is no stage here.
        await stage.hold(0.1);
        await reread(stage.page, 'shows');
        await stage.hold(1.5);
      }
    }),
    'lineup-locked-row': desk({
      covers: ['lineup-locked-row'],
      controls: ['map', 'lineup'],
      tall: 600,
      away: ['button:has-text("Add a stream")'],
      start: [430, 300],
      noPointer: true,
      before: first(5, 4),
      play: async stage => {
        await stage.hold(0.9);
        await changes(stage, ({ show }) => {
          const locked = show.lineup.find((each: Json) => each.streamId === STREAMS.badger);
          Object.assign(locked, { position: null, absence: 'locked' });
          let position = 0;
          for (const each of show.lineup) if (each.absence === null) each.position = position += 1;
        });
        await reread(stage.page, 'shows');
        await stage.hold(2.2);
      }
    }),
    'show-sound-level': desk({
      covers: ['show-sound-level', 'ui-slider'],
      controls: ['sound'],
      below: 130,
      start: [520, 370],
      play: async stage => {
        await stage.hold(0.3);
        await stage.click('[aria-label^="Sound of The show"]', { across: 0.6, down: 0.7, seconds: 0.6 });
        await stage.hold(0.6);
        await slide(stage, 0.62);
        await takes(stage, 0.3);
        await stage.hold(0.4);
        await stage.click(`${POPOVER} [role="switch"]`, { across: 0.6, down: 0.7, seconds: 0.5 });
        await takes(stage, 0.4);
        await stage.hold(1.1);
      }
    }),
    'stream-sound-level': desk({
      covers: ['stream-sound-level'],
      controls: ['lineup'],
      away: ['button:has-text("Add a stream")'],
      below: 110,
      start: [480, 345],
      before: first(2, 2),
      play: async stage => {
        await stage.hold(0.3);
        await stage.click('[aria-label^="Sound of Badger overhead"]', { across: 0.6, down: 0.7, seconds: 0.6 });
        await stage.hold(0.6);
        await slide(stage, 0.7);
        await takes(stage, 0.3);
        await stage.hold(0.4);
        await stage.click(`${POPOVER} [role="switch"]`, { across: 0.6, down: 0.7, seconds: 0.5 });
        await takes(stage, 0.4);
        await stage.hold(1.1);
      }
    })
  }
};
