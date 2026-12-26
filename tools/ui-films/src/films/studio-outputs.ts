import type { Area } from '../film.ts';
import { ORGANISATION, openStudio } from '../studio.ts';
import { AGENT_SYSTEM, agentSays, OUTPUT, outputsOf, serveOutputs, TWITCH } from '../studio-outputs.ts';
import {
  ALERT,
  DIALOG,
  ELSEWHERE,
  isolate,
  ISOLATED,
  mark,
  marked,
  OPENED,
  putAway,
  readAhead,
  SAID,
  SMALL,
  TITLE,
  without
} from '../studio-parts.ts';
import { serveShows } from '../studio-shows.ts';
import { answer, MADE, madeId, reread, tell } from '../studio-world.ts';

const press = { across: 0.8, down: 0.75 };
const row = (name: string) => `[data-slot="item"]:has-text("${name}")`;
const section = (title: string) => `section:has(h2:text-is("${title}"))`;

interface Going {
  channelId: string;
}

/** Every output of the list, and only there: a page of one has rows of its own. */
const ROWS = 'main [role="list"] > a[data-slot="item"]';

const WATCH = 'button:has-text("Watch show")';
const TABS = marked('kept');

export const area: Area = {
  films: {
    'output-watch-show': {
      covers: ['output-watch-show'],
      app: 'studio',
      viewport: { width: 860, height: 560 },
      start: [560, 200],
      staging: ISOLATED,
      open: async page => {
        await serveShows(page, { stage: true });
        await openStudio(page, `/outputs/${OUTPUT}`, WATCH);
        // The page scrolls to the show as it opens: here it opens in sight.
        await page.addStyleTag({
          content: `${TABS} { gap: 14px !important; width: 560px } ${TABS} > :first-child { border: 0 }`
        });
        await isolate(page, '[data-slot="tabs"]:has([data-slot="page-tabs-bar"])', {
          gone: [`${TABS} [role="tablist"]`, `${TABS} [role="tabpanel"]`],
          below: 380
        });
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(WATCH, { across: 0.7, down: 0.7, seconds: 0.6 });
        await stage.page.waitForTimeout(1500);
        await stage.hold(3);
        await stage.click('button:has-text("Close show")', { across: 0.7, down: 0.7, seconds: 0.4 });
        await stage.hold(1);
      }
    },
    'outputs-arrive': {
      covers: ['outputs-list'],
      app: 'studio',
      viewport: SMALL,
      start: [560, 360],
      staging: {
        sheetAll: true,
        parts: [{ at: TITLE }, { at: ROWS }, { at: 'main [data-slot="spinner"]' }],
        sheet: 18,
        nudge: [6, 6]
      },
      open: async page => {
        const { world } = await serveOutputs(page);
        world.wait('/outputs');
        await openStudio(page, '/outputs', 'h1:text-is("Outputs")');
        await without(page, SAID, ...ELSEWHERE);
      },
      play: async stage => {
        await stage.hold(1.2);
        await answer(stage.page);
        await stage.hold(0.9);
        await stage.move(await stage.at(row('Live from the sanctuary — OBS'), 0.4, 0.7), 0.6);
        await stage.hold(0.35);
        await stage.click(row('Night watch — OBS'), { across: 0.45, down: 0.75, seconds: 0.5 });
        await stage.hold(1.4);
      }
    },
    'output-new': {
      covers: ['output-new'],
      app: 'studio',
      viewport: SMALL,
      start: [420, 160],
      staging: { parts: [{ at: TITLE }, { at: marked('new') }, ...OPENED], sheet: 18, nudge: [6, 6] },
      open: async page => {
        await serveOutputs(page);
        await openStudio(page, '/outputs', row('Night watch — OBS'));
        const other = `/organisations/${ORGANISATION}/outputs/${OUTPUT}`;
        await readAhead(page, other, 'h2:text-is("Going out")', row('Night watch — OBS'));
        await without(page, SAID, ROWS);
        await mark(page, 'a:has-text("New output")', 'new');
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('a:has-text("New output")', { ...press, seconds: 0.8 });
        await stage.hold(0.4);
        await stage.click(`${DIALOG} input[name="name"]`, { across: 0.6, down: 0.7, seconds: 0.5 });
        await stage.type('Waterhole, evenings', 0.05);
        await stage.hold(0.2);
        await stage.move(await stage.at(`${DIALOG} select`, 0.8, 0.75), 0.4);
        await stage.hold(0.3);
        await stage.page.locator(`${DIALOG} select`).selectOption({ label: 'Follow Live from the sanctuary' });
        await stage.hold(0.6);
        await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.5 });
        await stage.hold(0.7);
        await answer(stage.page);
        await stage.hold(1.8);
      }
    },
    'output-delete': {
      covers: ['output-delete'],
      app: 'studio',
      viewport: SMALL,
      start: [500, 330],
      staging: {
        sheetAll: true,
        parts: [{ at: TITLE }, { at: marked('kept') }, { at: ROWS }, ...OPENED],
        sheet: 18,
        nudge: [6, 6]
      },
      open: async page => {
        await serveOutputs(page);
        await openStudio(page, `/outputs/${OUTPUT}`, 'h2:text-is("Going out")');
        await tell(page, AGENT_SYSTEM, agentSays());
        await without(page, SAID);
        const last = section('Delete this output');
        await mark(page, last, 'kept');
        await putAway(page, [
          '[data-slot="page-tabs-bar"]',
          `main section:not(:has(h2:text-is("Delete this output")))`
        ]);
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('button:text-is("Delete output")', { ...press, seconds: 0.8 });
        await stage.hold(0.8);
        await stage.click(`${ALERT} button:text-is("Delete")`, { ...press, seconds: 0.6 });
        await stage.hold(0.7);
        await answer(stage.page);
        await stage.hold(1.5);
      }
    },
    'output-not-found': {
      covers: ['output-not-found'],
      app: 'studio',
      viewport: SMALL,
      start: [360, 260],
      staging: {
        sheetAll: true,
        parts: [{ at: 'aside li' }, { at: 'main [data-slot="empty"]' }, ...OPENED],
        sheet: 18,
        nudge: [6, 6]
      },
      open: async page => {
        await serveOutputs(page);
        // Pinned on this browser since before somebody else deleted it.
        await page.addInitScript(
          to => localStorage.setItem('studio.pins', JSON.stringify([{ to, label: 'Autumn rut', kind: 'output' }])),
          `/organisations/${ORGANISATION}/outputs/019c0000-0000-7000-8000-000000000001`
        );
        await openStudio(page, '/outputs', row('Night watch — OBS'));
        await without(page, ROWS);
      },
      play: async stage => {
        await stage.hold(0.5);
        await stage.click('a:has-text("Autumn rut")', { across: 0.75, down: 0.75, seconds: 0.8 });
        await stage.hold(1.8);
      }
    },
    'output-tabs': {
      covers: ['output-tabs'],
      app: 'studio',
      viewport: SMALL,
      start: [500, 260],
      staging: ISOLATED,
      open: async page => {
        const { output } = await serveOutputs(page);
        output.previews = [{ id: madeId(11), gatewayId: 'conservationtv', params: {}, createdAt: MADE }];
        await openStudio(page, `/outputs/${OUTPUT}`, 'h2:text-is("Going out")');
        // The first of what is on each tab stands for all of it.
        await isolate(page, '*:has(> [data-slot="page-tabs-bar"])', {
          away: ['a:text-is("Outputs")', 'header:has(h1)', 'button:has-text("Watch show")'],
          gone: ['main [role="tabpanel"] section ~ section'],
          below: 200
        });
      },
      play: async stage => {
        await stage.hold(0.5);
        for (const [tab, seconds] of [
          ['Previews', 0.9],
          ['Recording', 0.5],
          ['Traffic', 0.5],
          ['Configuration', 0.7]
        ] as const) {
          await stage.click(`[role="tab"]:has-text("${tab}")`, { across: 0.75, down: 0.75, seconds });
          await stage.hold(0.85);
        }
        await stage.hold(0.4);
      }
    },
    'output-right-now': {
      covers: ['output-right-now'],
      app: 'studio',
      viewport: SMALL,
      start: [500, 350],
      staging: { ...ISOLATED, noPointer: true },
      open: async page => {
        await serveOutputs(page);
        await openStudio(page, `/outputs/${OUTPUT}`, 'h2:text-is("Going out")');
        await isolate(page, section('Right now'), { below: 90 });
      },
      play: async stage => {
        const says = (obs: Parameters<typeof agentSays>[0], phase?: string) =>
          tell(stage.page, AGENT_SYSTEM, agentSays(obs, phase));
        const nothing = { forwards: [], inputs: {} };
        await stage.hold(1.3);
        await says({ state: 'starting', version: null, streaming: null, program: null }, 'idle');
        await stage.hold(1.1);
        await says({ streaming: 'starting', program: nothing }, 'downloading-assets');
        await stage.hold(1.1);
        await says({});
        await stage.hold(1.6);
        await says({ streaming: 'reconnecting' });
        await stage.hold(1);
        await says({});
        await stage.hold(1.2);
      }
    },
    'output-going-out-diagram': {
      covers: ['output-going-out-diagram'],
      app: 'studio',
      viewport: SMALL,
      start: [500, 350],
      staging: { ...ISOLATED, noPointer: true },
      open: async page => {
        await serveOutputs(page);
        await openStudio(page, `/outputs/${OUTPUT}`, 'h2:text-is("Going out")');
        await isolate(page, `${section('Going out')} div.rounded-xl`, { below: 40 });
      },
      play: async stage => {
        const own = outputsOf(stage.page);
        const again = () => reread(stage.page);
        const forward = own.output.forwards.find((part: Going) => part.channelId === TWITCH);
        await stage.hold(1.2);
        own.health.set(`forward:${forward.id}`, 'failing');
        await again();
        await stage.hold(1.4);
        own.health.set(`program:${OUTPUT}`, 'failing');
        own.health.set(`forward:${forward.id}`, 'affected');
        await again();
        await stage.hold(1.4);
        own.health.clear();
        await again();
        await stage.hold(1.1);
        own.output.previews = [{ id: madeId(11), gatewayId: 'conservationtv', params: {}, createdAt: MADE }];
        await again();
        await stage.hold(1.6);
      }
    }
  }
};
