import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import { openStudio } from '../studio.ts';
import { ALERT, arrival, bringTo, DIALOG, mark, marked, OPENED, retype, room, ROOM } from '../studio-parts.ts';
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

/** A film of the organisation's own commands, at the top of the window with room for `rows` of them. */
const yours = (film: Pick<Film, 'covers' | 'play' | 'start'>, below = 0): Film => ({
  ...film,
  app: 'studio',
  viewport: { width: 1000, height: 660 },
  staging: {
    parts: [{ at: marked('yours') }, { at: ROOM }, ...OPENED],
    sheet: 22,
    nudge: [6, 6]
  },
  open: async page => {
    await openCommands(page);
    await openStudio(page, '/chat-commands', row('feeding'));
    await mark(page, 'section:has(a:text-is("Add command"))', 'yours');
    await bringTo(page, marked('yours'), 30);
    await room(page, marked('yours'), { below });
  }
});

/** A film of the first of the standard commands, where they begin. */
const standard = (film: Pick<Film, 'covers' | 'play' | 'start'>, changed: boolean): Film => ({
  ...yours(film),
  open: async page => {
    await openCommands(page, changed);
    await openStudio(page, '/chat-commands', row('ptzhome'));
    // The heading and two rows are enough of a list this long.
    await page.addStyleTag({
      content: `${marked('yours')} [role="list"] > :nth-child(n + 3) { display: none }`
    });
    await mark(page, 'section:has(h2:text-is("Camera commands"))', 'yours');
    await bringTo(page, marked('yours'), 30);
    await room(page, marked('yours'));
  }
});

const press = { across: 0.8, down: 0.75 };

export const area: Area = {
  films: {
    'chat-commands-arrive': arrival(['chat-commands-list'], {
      link: 'Chat commands',
      ready: 'h2:text-is("Camera commands")',
      reads: ['/chat-commands', '/standard-chat-commands'],
      from: ['/shows', '[data-slot="item"]'],
      world: page => openCommands(page),
      after: async stage => {
        await stage.move([760, 470], 0.6);
        await stage.scroll(2900, 2.2);
        await stage.hold(1.2);
      }
    }),
    'chat-command-add': yours(
      {
        covers: ['chat-command-add'],
        start: [560, 330],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(`${marked('yours')} a:text-is("Add command")`, { ...press, seconds: 0.7 });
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
      81
    ),
    'chat-command-edit': yours({
      covers: ['chat-command-edit'],
      start: [560, 330],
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
    }),
    'chat-command-edit-standard': standard(
      {
        covers: ['chat-command-edit'],
        start: [560, 420],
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
      false
    ),
    'chat-command-switch': yours({
      covers: ['chat-command-switch'],
      start: [700, 330],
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
    }),
    'chat-command-delete': yours({
      covers: ['chat-command-delete'],
      start: [560, 330],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(button('otters', 'Delete'), { ...press, seconds: 0.7 });
        await stage.hold(0.6);
        await stage.click(`${ALERT} button:text-is("Delete")`, { ...press, seconds: 0.6 });
        await stage.hold(0.7);
        await answer(stage.page);
        await stage.hold(1.4);
      }
    }),
    'chat-command-reset': standard(
      {
        covers: ['chat-command-reset'],
        start: [560, 420],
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
      true
    )
  }
};
