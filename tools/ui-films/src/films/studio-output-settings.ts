import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import { keepLogos } from '../services.ts';
import { openStudio, SHOW } from '../studio.ts';
import {
  AGENT_SYSTEM,
  agentSays,
  OUTPUT,
  type Outputs,
  outputsOf,
  RIVERSIDE,
  RIVERSIDE_GATEWAY,
  RTMP,
  serveOutputs,
  SPARE
} from '../studio-outputs.ts';
import { ALERT, choose, DIALOG, isolate, ISOLATED, marked, MENU, retype, SMALL } from '../studio-parts.ts';
import { answer, MADE, madeId, reread, tell } from '../studio-world.ts';

// What an output's page changes about it. Each film keeps only the part of the page it is about and what that changes,
// brought together, and puts the rest away.

const press = { across: 0.8, down: 0.75 };
const section = (title: string) => `section:has(h2:text-is("${title}"))`;
const OUT = section('Going out');
/** The rows under how it goes out, in the order they are in, all but those named. */
const rowsBut = (...kept: string[]) =>
  ['Night watch', 'Renderer', 'riverside-pi-1', 'Standby', 'Reads streams from', 'Programme', 'Recording']
    .filter(row => !kept.includes(row))
    .map(row => `${OUT} [data-slot="item"]:has([data-slot="item-title"]:has-text("${row}"))`);
const OUT_TITLE = `${OUT} > div:has(h2)`;
const ROWS = `${OUT} [role="list"]`;
const NAME = 'header:has(h1)';
const TABS = '[data-slot="page-tabs-bar"]';
const DIAGRAM = `${OUT} div.rounded-xl`;
const FACTS = 'section:has(dt:text-is("Name")), section:has(button:text-is("Rename"))';
const NOW = section('Right now');
/** What each section is called, and what adds to it. */
const HEADS = 'main section > div:has(> div > h2)';
const PIN = `${NAME} > :last-child`;
/** Where a row says how its health was decided. */
const DECIDED = 'main [data-slot="item-content"] > :nth-child(n + 3)';
const WATCH = 'button:has-text("Watch show")';
/** The rows of a section other than one. */
const only = (title: string, name: string) => `${section(title)} [data-slot="item"]:not(:has-text("${name}"))`;
const PARTS = ['Channels', 'Chat control', 'Previews', 'Delete this output'];
const partsBut = (...kept: string[]) => PARTS.filter(part => !kept.includes(part)).map(section);

interface Going {
  channelId: string;
}

interface Kept {
  /** What of the page is put away. */
  away: string[];
  /** What of it is, whenever it comes. */
  gone?: string[];
  /** Keeps what each section is called. */
  titled?: boolean;
  /** Room for what comes. */
  below?: number;
  /** How things are before the page opens. */
  before?: (own: Outputs) => void;
  /** What is on the page once it is there. */
  ready?: string;
  query?: string;
  /** Keeps the output's name and status over the rest, rather than its tabs. */
  named?: boolean;
  /** Says what the agent does, or leaves it asking. */
  told?: boolean;
  /** What more to do once the page is there. */
  arrange?: (page: Page) => Promise<void>;
}

// complexity: each way it can be framed or opened has what it is without being asked.
const kept = (
  film: Pick<Film, 'covers' | 'play' | 'start'>,
  {
    away,
    below = 0,
    before,
    ready = 'h2:text-is("Going out")',
    query = '',
    told = true,
    named = false,
    titled = false,
    gone = [],
    arrange
  }: Kept
): Film => ({
  ...film,
  app: 'studio',
  viewport: SMALL,
  staging: ISOLATED,
  open: async page => {
    const own = await serveOutputs(page);
    before?.(own);
    await openStudio(page, `/outputs/${OUTPUT}${query}`, ready);
    if (told) await tell(page, AGENT_SYSTEM, agentSays());
    await arrange?.(page);
    const back = 'a:text-is("Outputs")';
    // What the rest of the page is in, with its name or without.
    await isolate(page, `*:has(> ${named ? NAME : TABS})`, {
      away: [back, PIN, named ? TABS : NAME, ...away],
      gone: titled ? gone : [HEADS, ...gone],
      below
    });
  }
});

/** Presses a button of a row's, changes what its dialog holds, and saves it. */
const saved =
  (row: string, change: Film['play']): Film['play'] =>
  async stage => {
    await stage.hold(0.4);
    await stage.click(`[data-slot="item"]:has-text("${row}") button:text-is("Edit")`, { ...press, seconds: 0.7 });
    await stage.hold(0.45);
    await change(stage);
    await stage.hold(0.4);
    await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.5 });
    await stage.hold(0.7);
    await answer(stage.page);
    await stage.hold(1.4);
  };

/** Asks with a button, and agrees with the alert it opens. */
const agreed =
  (ask: string, agree: string): Film['play'] =>
  async stage => {
    await stage.hold(0.4);
    await stage.click(ask, { ...press, seconds: 0.8 });
    await stage.hold(0.7);
    await stage.click(`${ALERT} button:text-is("${agree}")`, { ...press, seconds: 0.6 });
    await stage.hold(0.7);
    await answer(stage.page);
    await stage.hold(1.5);
  };

/** Opens a section's menu, and chooses from it. */
const added =
  (title: string, open: string, item: string): Film['play'] =>
  async stage => {
    await stage.hold(0.4);
    await stage.click(`${section(title)} button:has-text("${open}")`, { ...press, seconds: 0.7 });
    await stage.hold(0.65);
    await stage.click(`${MENU} [role="menuitem"]:has-text("${item}")`, { across: 0.6, down: 0.7, seconds: 0.5 });
    await stage.hold(0.8);
    await answer(stage.page);
    await stage.hold(1.5);
  };

const channel = (n: number, kind: string, name: string) => ({
  id: madeId(n),
  kind,
  name,
  externalId: kind === 'twitch' ? '361746171' : null,
  externalLogin: kind === 'twitch' ? name : null,
  createdAt: '2026-05-02T09:00:00.000Z'
});
const preview = (n: number, gatewayId: string) => ({ id: madeId(n), gatewayId, params: {}, createdAt: MADE });
const status = async (page: Page, health?: string) => {
  const own = outputsOf(page);
  own.health.clear();
  if (health) own.health.set(`program:${OUTPUT}`, health);
  await reread(page);
};

export const area: Area = {
  films: {
    'output-choose-agent': kept(
      {
        covers: ['output-go-on-air-agent'],
        start: [500, 350],
        play: async stage => {
          const { health } = outputsOf(stage.page);
          health.set(`program:${OUTPUT}`, 'unknown');
          await stage.hold(0.5);
          await choose(stage, 'select[aria-label^="The agent"][aria-label$="runs on"]', RIVERSIDE, 0.8);
          await stage.hold(0.7);
          await reread(stage.page, 'subjects');
          await answer(stage.page);
          await stage.hold(1.2);
          await tell(
            stage.page,
            AGENT_SYSTEM,
            agentSays({ state: 'starting', streaming: null, program: null }, 'idle')
          );
          await stage.hold(1.1);
          await tell(stage.page, AGENT_SYSTEM, agentSays());
          await status(stage.page);
          await stage.hold(1.7);
        }
      },
      {
        gone: [
          'main [role="list"] > :has(select[aria-label^="The agent that stands by"])',
          'main dl > :nth-child(n + 4)'
        ],
        away: [FACTS, ...rowsBut('riverside-pi-1'), ...partsBut()],
        below: 165,
        told: false,
        named: true,
        before: own => {
          own.output.device = null;
          own.health.set(`program:${OUTPUT}`, 'unknown');
        }
      }
    ),
    // Where it goes, by itself, for a reel.
    'output-to-three': kept(
      { covers: ['output-go-on-air-agent'], start: [500, 350], play: stage => stage.hold(2) },
      {
        away: [FACTS, ...rowsBut('riverside-pi-1'), ...partsBut()],
        named: true,
        arrange: keepLogos,
        before: own => {
          own.channels = [
            channel(11, 'twitch', 'simulosanctuary'),
            channel(12, 'rtmp', 'YouTube'),
            channel(13, 'rtmp', 'Instagram')
          ];
          own.output.recorders = [];
          own.output.forwards = [11, 12, 13].map(n => ({
            ...own.output.forwards[0],
            id: madeId(n),
            channelId: madeId(n),
            enabled: true
          }));
        }
      }
    ),
    'output-rename': kept(
      {
        covers: ['output-rename'],
        start: [500, 350],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click('button:text-is("Rename")', { ...press, seconds: 0.8 });
          await stage.hold(0.4);
          await retype(stage, `${DIALOG} input`, 'Night watch, all summer', 0.05);
          await stage.hold(0.25);
          await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.5 });
          await stage.hold(0.7);
          await answer(stage.page);
          await stage.hold(1.4);
        }
      },
      { named: true, away: [NOW, OUT, 'dl > div:has(dt:text-is("Created"))', ...partsBut()] }
    ),
    'output-stop-going-out': kept(
      {
        covers: ['output-stop-going-out'],
        start: [500, 350],
        play: agreed('button:text-is("Clear")', 'Stop it going out')
      },
      { away: [TABS, FACTS, NOW, ...rowsBut('riverside-pi-1'), ...partsBut()] }
    ),
    'output-standby': kept(
      {
        covers: ['output-standby'],
        start: [500, 350],
        play: async stage => {
          await stage.hold(0.5);
          await choose(stage, 'select[aria-label^="The agent that stands by"]', SPARE, 0.8);
          await stage.hold(0.8);
          await answer(stage.page);
          await stage.hold(1.6);
        }
      },
      { below: 10, away: [TABS, FACTS, NOW, DIAGRAM, ...rowsBut('Standby'), ...partsBut()] }
    ),
    'output-choose-show': kept(
      {
        covers: ['output-choose-show'],
        start: [500, 350],
        play: async stage => {
          await stage.hold(0.5);
          await choose(stage, 'select[aria-label^="The show"]', SHOW, 0.8);
          await stage.hold(0.8);
          await answer(stage.page);
          await stage.hold(1.6);
        }
      },
      {
        before: ({ output }) => (output.showId = null),
        // The tabs keep their place, for the button to come at the end of it.
        gone: [`${TABS} [role="tab"]`],
        away: [FACTS, NOW, DIAGRAM, ...rowsBut('Night watch'), ...partsBut()]
      }
    ),
    'output-drive-from-outside': kept(
      {
        covers: ['output-drive-from-outside'],
        start: [500, 350],
        play: agreed('button:text-is("Drive from outside")', 'Drive from outside')
      },
      {
        below: 190,
        titled: true,
        away: [OUT_TITLE, TABS, FACTS, NOW, DIAGRAM, ...rowsBut('Night watch'), ...partsBut()]
      }
    ),
    'output-control-details': kept(
      {
        covers: ['output-control-details'],
        start: [500, 350],
        play: async stage => {
          await stage.hold(1.1);
          await answer(stage.page);
          await stage.hold(0.8);
          await stage.click('[aria-label="Copy obs-websocket password"]', { ...press, seconds: 0.8 });
          await stage.hold(1.9);
          await stage.click('[aria-label="Copy stream input URL"]', { ...press, seconds: 0.6 });
          await stage.hold(1.9);
        }
      },
      {
        below: 86,
        ready: 'h2:text-is("Driving it from outside")',
        before: ({ output, world }) => {
          Object.assign(output, { control: 'external', showId: null });
          world.wait(`/outputs/${OUTPUT}/control`);
        },
        away: [TABS, FACTS, NOW, OUT, ...partsBut()]
      }
    ),
    'output-renderer': kept(
      {
        covers: ['output-renderer'],
        start: [500, 350],
        play: saved('Renderer', async stage => choose(stage, `${DIALOG} select`, 'native'))
      },
      { away: [TABS, FACTS, NOW, DIAGRAM, ...rowsBut('Renderer'), ...partsBut()] }
    ),
    'output-input-gateway': kept(
      {
        covers: ['output-input-gateway'],
        start: [500, 350],
        play: saved('Reads streams from', async stage => choose(stage, `${DIALOG} select`, RIVERSIDE_GATEWAY))
      },
      {
        away: [TABS, FACTS, NOW, DIAGRAM, ...rowsBut('Reads streams from'), ...partsBut()]
      }
    ),
    'output-encoding': kept(
      {
        covers: ['output-encoding'],
        start: [500, 350],
        play: saved('keyframes', async stage => {
          await choose(stage, `${DIALOG} select[name="resolution"]`, '2560x1440');
          await stage.hold(0.3);
          await choose(stage, `${DIALOG} select[name="fps"]`, '60', 0.4);
          await stage.hold(0.3);
          await retype(stage, `${DIALOG} input[name="bitrateKbps"]`, '9000', 0.1);
        })
      },
      { away: [TABS, FACTS, NOW, DIAGRAM, ...rowsBut('Programme'), ...partsBut()] }
    ),
    'output-recording-switch': kept(
      {
        covers: ['output-recording-switch'],
        start: [500, 350],
        play: async stage => {
          await stage.hold(0.5);
          await stage.click('[role="switch"][aria-label^="Record"]', { across: 0.6, down: 0.7, seconds: 0.8 });
          await stage.hold(0.6);
          await answer(stage.page);
          await stage.hold(1.7);
        }
      },
      {
        before: ({ output }) => (output.recorders = []),
        away: [TABS, FACTS, NOW, ...rowsBut('Recording'), ...partsBut()]
      }
    ),
    'output-add-channel': kept(
      {
        covers: ['output-add-channel'],
        start: [500, 350],
        play: added('Channels', 'Add channel', 'YouTube')
      },
      {
        below: 100,
        before: own => {
          own.channels = [...own.channels, channel(31, 'rtmp', 'YouTube')];
          own.output.forwards = own.output.forwards.filter((part: Going) => part.channelId !== RTMP);
        },
        titled: true,
        gone: [DECIDED],
        away: [OUT_TITLE, TABS, FACTS, NOW, ROWS, ...partsBut('Channels')]
      }
    ),
    'output-channel-switch': kept(
      {
        covers: ['output-channel-switch'],
        start: [500, 350],
        play: async stage => {
          const toggle = '[aria-label="Send the programme to simulosanctuary"]';
          await stage.hold(0.5);
          await stage.click(toggle, { across: 0.6, down: 0.7, seconds: 0.8 });
          await stage.hold(0.5);
          await answer(stage.page);
          await stage.hold(1.3);
          await stage.press();
          await stage.hold(0.5);
          await answer(stage.page);
          await stage.hold(1.2);
        }
      },
      { gone: [DECIDED], away: [TABS, FACTS, NOW, ROWS, only('Channels', 'simulosanctuary'), ...partsBut('Channels')] }
    ),
    'output-remove-channel': kept(
      {
        covers: ['output-remove-channel'],
        start: [500, 350],
        play: agreed(
          `${section('Channels')} [data-slot="item"]:has-text("Facebook Live") button:text-is("Remove")`,
          'Remove'
        )
      },
      { gone: [DECIDED], away: [TABS, FACTS, NOW, ROWS, ...partsBut('Channels')] }
    ),
    'output-chat-control-add': kept(
      {
        covers: ['output-chat-control-add'],
        start: [500, 350],
        play: added('Chat control', 'Add channel', 'simulowildlife')
      },
      {
        below: 78,
        before: own => (own.channels = [...own.channels, channel(32, 'twitch', 'simulowildlife')]),
        titled: true,
        away: [TABS, FACTS, NOW, OUT, ...partsBut('Chat control')]
      }
    ),
    'output-chat-control-remove': kept(
      {
        covers: ['output-chat-control-remove'],
        start: [500, 350],
        play: agreed(`${section('Chat control')} button:text-is("Remove")`, 'Remove')
      },
      {
        before: own => {
          own.channels = [...own.channels, channel(32, 'twitch', 'simulowildlife')];
          own.output.controlChannels = [{ channelId: madeId(32), createdAt: '2026-05-02T09:00:00.000Z' }];
        },
        away: [TABS, FACTS, NOW, OUT, ...partsBut('Chat control')]
      }
    ),
    'output-add-preview': kept(
      {
        covers: ['output-add-preview'],
        start: [500, 350],
        play: added('Previews', 'Add preview', 'Riverside')
      },
      {
        below: 112,
        before: ({ output }) => {
          output.previews = [preview(12, 'conservationtv')];
          output.forwards = output.forwards.filter((part: Going) => part.channelId !== RTMP);
        },
        titled: true,
        away: [OUT_TITLE, WATCH, FACTS, NOW, ROWS, ...partsBut('Previews')]
      }
    ),
    'output-remove-preview': kept(
      {
        covers: ['output-remove-preview'],
        start: [500, 350],
        play: agreed(
          `${section('Previews')} [data-slot="item"]:has-text("Riverside") button:text-is("Remove")`,
          'Remove'
        )
      },
      {
        before: ({ output }) => {
          output.previews = [preview(12, 'conservationtv'), preview(13, RIVERSIDE_GATEWAY)];
          output.forwards = output.forwards.filter((part: Going) => part.channelId !== RTMP);
        },
        away: [WATCH, FACTS, NOW, ROWS, ...partsBut('Previews')]
      }
    ),
    'output-preview-copy': kept(
      {
        covers: ['output-preview-copy'],
        start: [500, 350],
        play: async stage => {
          await stage.hold(1);
          await answer(stage.page);
          await stage.hold(0.5);
          await stage.move(await stage.at('[aria-label="Copy the relay url"]', 0.7, 0.75), 0.7);
          await stage.hold(1.1);
          await stage.press();
          await stage.hold(1.9);
          await stage.move(await stage.at('[aria-label^="Copy the 192.168"]', 0.7, 0.75), 0.8);
          await stage.hold(1.1);
          await stage.press();
          await stage.hold(1.9);
        }
      },
      {
        ready: 'h2:text-is("On the internet")',
        query: '?tab=previews',
        before: ({ output }) => (output.previews = [preview(12, 'conservationtv'), preview(13, RIVERSIDE_GATEWAY)]),
        away: [TABS]
      }
    ),
    'output-traffic-load': kept(
      {
        covers: ['output-traffic-load'],
        start: [500, 350],
        play: async stage => {
          await stage.hold(0.5);
          await stage.click('[role="tab"]:has-text("Traffic")', { across: 0.75, down: 0.75, seconds: 0.8 });
          await stage.hold(1.1);
          await answer(stage.page);
          await stage.hold(2);
        }
      },
      {
        below: 350,
        query: '?tab=recording',
        ready: 'h2:text-is("Recording")',
        before: ({ output, world }) => {
          output.previews = [preview(12, 'conservationtv')];
          world.wait('POST /subjects/metrics/query');
        },
        titled: true,
        gone: ['main [role="tabpanel"] section + section [data-slot="item"]:not(:nth-child(2))'],
        away: [WATCH]
      }
    ),
    'output-traffic-hover': kept(
      {
        covers: ['output-traffic-hover'],
        start: [500, 450],
        play: async stage => {
          const chart = '[data-slot="chart"]';
          await stage.hold(0.4);
          await stage.move(await stage.at(chart, 0.75, 0.5), 0.8);
          await stage.hold(0.5);
          await stage.move(await stage.at(chart, 0.32, 0.45), 2.4);
          await stage.hold(0.7);
          await stage.move([560, 450], 0.7);
          await stage.hold(0.9);
        }
      },
      {
        query: '?tab=traffic',
        ready: '[data-slot="chart"] path.recharts-curve',
        titled: true,
        away: [TABS, section('Each way out')]
      }
    ),
    'output-traffic-advance': {
      ...kept(
        {
          covers: ['output-traffic-advance'],
          start: [500, 540],
          play: async stage => {
            await stage.hold(1);
            for (let i = 0; i < 6; i++) {
              // Two minutes on: the next bucket has closed.
              await stage.page.clock.fastForward(120_000);
              await stage.hold(0.05);
              await outputsOf(stage.page).world.quiet();
              await stage.hold(0.6);
            }
            await stage.hold(0.8);
          }
        },
        {
          query: '?tab=traffic',
          ready: '[data-slot="chart"] path.recharts-curve',
          titled: true,
          away: [TABS, section('Each way out')]
        }
      ),
      staging: { parts: [{ at: marked('kept') }], sheet: 22, noPointer: true }
    }
  }
};
