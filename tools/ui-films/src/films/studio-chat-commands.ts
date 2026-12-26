import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import { openStudio } from '../studio.ts';
import { ALERT, DIALOG, isolate, ISOLATED, retype, SAID, SMALL, without } from '../studio-parts.ts';
import { answer, MADE, madeId, World } from '../studio-world.ts';

const COMMANDS = [
  {
    id: madeId(1),
    name: 'feeding',
    action: { kind: 'reply', text: 'The feeders are filled at 8am and 5pm.' },
    audience: 'everyone',
    cooldownSeconds: 30,
    enabled: true,
    triggeredAt: '2026-06-01T10:18:00.000Z',
    createdAt: '2026-03-02T09:00:00.000Z'
  },
  {
    id: madeId(2),
    name: 'otters',
    action: { kind: 'reply', text: 'Moss and Pebble share the river pool.' },
    audience: 'subscriber',
    cooldownSeconds: 60,
    enabled: true,
    triggeredAt: '2026-06-01T08:30:00.000Z',
    createdAt: '2026-04-11T09:00:00.000Z'
  }
];

const row = (name: string) => `[data-slot="item"]:has([aria-label="Answer to !${name} in chat"])`;
const button = (name: string, label: string) => `${row(name)} button:text-is("${label}")`;

interface Named {
  name: string;
}

/** The page with two commands of the organisation's own, and what may be done to them and to the standard ones. */
async function openCommands(page: Page, changed = false) {
  const world = await World.over(page);
  let commands = structuredClone(COMMANDS);
  const standard = await World.read('/standard-chat-commands');
  world.serve('/chat-commands', () => ({ commands }));
  world.serve('/standard-chat-commands', () => standard);
  world.on('POST', /^\/chat-commands$/u, body => {
    const command = { ...body, id: madeId(3), enabled: true, triggeredAt: null, createdAt: MADE };
    commands = [...commands, command];
    return command;
  });
  world.on('PATCH', /^\/chat-commands\/([^/]+)$/u, (body, [id]) =>
    Object.assign(
      commands.find(command => command.id === id)!,
      body
    )
  );
  world.on('DELETE', /^\/chat-commands\/([^/]+)$/u, (_, [id]) => {
    commands = commands.filter(command => command.id !== id);
  });
  // A standard command goes back to how it came once it is reset.
  const came = structuredClone(standard.commands);
  const at = (name: string) => standard.commands.findIndex((command: Named) => command.name === name);
  if (changed) Object.assign(standard.commands[at('ptzhome')], { cooldownSeconds: 20, changedAt: MADE });
  world.on('PATCH', /^\/standard-chat-commands\/([^/]+)$/u, (body, [name]) =>
    Object.assign(standard.commands[at(name)], body, { changedAt: MADE })
  );
  world.on(
    'DELETE',
    /^\/standard-chat-commands\/([^/]+)$/u,
    (_, [name]) => (standard.commands[at(name)] = came[at(name)])
  );
  return world;
}

interface Shown {
  /** The commands shown: the one it is about, and what is left where that goes. */
  commands: string[];
  /** Whether the button that adds one is too, under what they are called. */
  adding?: boolean;
  below?: number;
  /** Whether the first standard command has been changed. */
  changed?: boolean;
}

/** A film of a command or two, in the middle of the window. */
const shown = (
  film: Pick<Film, 'covers' | 'play' | 'start'>,
  { commands, adding = false, below, changed }: Shown
): Film => ({
  ...film,
  app: 'studio',
  viewport: SMALL,
  staging: ISOLATED,
  open: async page => {
    await openCommands(page, changed);
    await openStudio(page, '/chat-commands', row('feeding'));
    const list = `section:has(${row(commands[0])})`;
    const others = commands.map(name => `:not(:has([aria-label="Answer to !${name} in chat"]))`).join('');
    await isolate(page, list, {
      away: [`${list} [data-slot="item"]${others}`, ...(adding ? [] : [`${list} > div:has(h2)`])],
      below
    });
  }
});

const press = { across: 0.8, down: 0.75 };

export const area: Area = {
  films: {
    'chat-commands-arrive': {
      covers: ['chat-commands-list'],
      app: 'studio',
      viewport: { width: 860, height: 700 },
      start: [470, 350],
      staging: {
        sheetAll: true,
        parts: [{ at: 'main [role="alert"]' }, { at: 'main section' }, { at: 'main [data-slot="spinner"]' }],
        sheet: 18,
        noPointer: true
      },
      open: async page => {
        const world = await openCommands(page);
        world.wait('/chat-commands', '/standard-chat-commands');
        await openStudio(page, '/chat-commands', 'h1:text-is("Chat commands")');
        // Each list's first command stands for all of it, by its word.
        await without(
          page,
          'main section [data-slot="item"] ~ [data-slot="item"]',
          'main section [data-slot="item-description"]',
          'main [data-slot="alert-description"]',
          SAID
        );
      },
      play: async stage => {
        await stage.hold(1.4);
        await answer(stage.page);
        await stage.hold(2.6);
      }
    },
    'chat-command-add': shown(
      {
        covers: ['chat-command-add'],
        start: [470, 350],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click('a:text-is("Add command")', { ...press, seconds: 0.7 });
          await stage.hold(0.35);
          await stage.click(`${DIALOG} input[name="name"]`, { across: 0.5, down: 0.7, seconds: 0.5 });
          await stage.type('nestbox');
          await stage.hold(0.2);
          await stage.click(`${DIALOG} input[name="text"]`, { across: 0.6, down: 0.7, seconds: 0.4 });
          await stage.type('Four owlets hatched in May.', 0.045);
          await stage.hold(0.2);
          await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.6 });
          await stage.hold(0.7);
          await answer(stage.page);
          await stage.hold(1.5);
        }
      },
      { commands: ['feeding'], adding: true, below: 94 }
    ),
    'chat-command-edit': shown(
      {
        covers: ['chat-command-edit'],
        start: [470, 350],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(button('feeding', 'Edit'), { ...press, seconds: 0.7 });
          await stage.hold(0.4);
          await retype(stage, `${DIALOG} input[name="text"]`, 'The feeders are filled at 7am and 6pm.', 0.045);
          await stage.hold(0.25);
          await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.6 });
          await stage.hold(0.7);
          await answer(stage.page);
          await stage.hold(1.5);
        }
      },
      { commands: ['feeding'] }
    ),
    'chat-command-edit-standard': shown(
      {
        covers: ['chat-command-edit'],
        start: [470, 350],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(button('ptzhome', 'Edit'), { ...press, seconds: 0.7 });
          await stage.hold(0.4);
          await retype(stage, `${DIALOG} input[name="cooldownSeconds"]`, '20', 0.12);
          await stage.hold(0.25);
          await stage.click(`${DIALOG} button[type="submit"]`, { ...press, seconds: 0.6 });
          await stage.hold(0.7);
          await answer(stage.page);
          await stage.hold(1.5);
        }
      },
      { commands: ['ptzhome'] }
    ),
    'chat-command-switch': shown(
      {
        covers: ['chat-command-switch'],
        start: [470, 350],
        play: async stage => {
          const toggle = '[aria-label="Answer to !feeding in chat"]';
          await stage.hold(0.4);
          await stage.click(toggle, { across: 0.6, down: 0.7, seconds: 0.8 });
          await stage.hold(0.45);
          await answer(stage.page);
          await stage.hold(1);
          await stage.press();
          await stage.hold(0.4);
          await answer(stage.page);
          await stage.hold(1.1);
        }
      },
      { commands: ['feeding'] }
    ),
    'chat-command-delete': shown(
      {
        covers: ['chat-command-delete'],
        start: [470, 350],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(button('otters', 'Delete'), { ...press, seconds: 0.7 });
          await stage.hold(0.6);
          await stage.click(`${ALERT} button:text-is("Delete")`, { ...press, seconds: 0.6 });
          await stage.hold(0.7);
          await answer(stage.page);
          await stage.hold(1.4);
        }
      },
      { commands: ['otters', 'feeding'] }
    ),
    'chat-command-reset': shown(
      {
        covers: ['chat-command-reset'],
        start: [470, 350],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(button('ptzhome', 'Reset'), { ...press, seconds: 0.7 });
          await stage.hold(0.6);
          await stage.click(`${ALERT} button:text-is("Reset")`, { ...press, seconds: 0.6 });
          await stage.hold(0.7);
          await answer(stage.page);
          await stage.hold(1.4);
        }
      },
      { commands: ['ptzhome'], changed: true }
    )
  }
};
