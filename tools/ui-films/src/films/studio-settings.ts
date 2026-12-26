import type { Page } from 'playwright';
import { answerOther } from '../other-organisation.ts';
import type { Area, Film } from '../film.ts';
import { answered, isolated, press } from '../isolated.ts';
import { ALERT, DIALOG, marked, readAhead, retype } from '../studio-parts.ts';
import { answer, MADE, madeId, World } from '../studio-world.ts';

const ADMINISTRATOR = { id: '@shared/organisationAdmin', label: 'Administrator' };
const PUBLISHER = { id: '@shared/streamPublisher', label: 'Publisher' };

interface Id {
  id: string;
}

interface Member {
  userId: string;
  roles: Id[];
}

/** The organisation's settings, which keep what is changed in them. */
async function answerSettings(page: Page) {
  const world = await World.over(page);
  const [organisation, said, invited] = await Promise.all([
    World.read(''),
    World.read('/members'),
    World.read('/invitations')
  ]);
  world.serve('', () => organisation);
  world.serve('/members', () => said);
  world.serve('/invitations', () => invited);
  world.on('PATCH', /^$/u, body => Object.assign(organisation, body));
  world.on('DELETE', /^$/u, () => undefined);
  const member = (id: string) => said.members.find((each: Member) => each.userId === id);
  world.on('PATCH', /^\/members\/me$/u, body => Object.assign(said.members[0], body));
  world.on('DELETE', /^\/members\/([^/]+)$/u, (_, [id]) => {
    said.members = said.members.filter((each: Member) => each.userId !== id);
  });
  for (const [path, role] of [
    ['admin', ADMINISTRATOR],
    ['publisher', PUBLISHER]
  ] as const) {
    world.on('PUT', new RegExp(`^/members/([^/]+)/${path}$`, 'u'), (_, [id]) => {
      member(id).roles.push(role);
    });
    world.on('DELETE', new RegExp(`^/members/([^/]+)/${path}$`, 'u'), (_, [id]) => {
      member(id).roles = member(id).roles.filter((each: Id) => each.id !== role.id);
    });
  }
  world.on('POST', /^\/invitations$/u, body => {
    const invitation = {
      ...invited.invitations[0],
      ...body,
      id: madeId(1),
      createdAt: MADE,
      expiresAt: '2026-06-15T10:30:00.000Z'
    };
    invited.invitations = [...invited.invitations, invitation];
    return invitation;
  });
  world.on('DELETE', /^\/invitations\/([^/]+)$/u, (_, [id]) => {
    invited.invitations = invited.invitations.filter((each: Id) => each.id !== id);
  });
}

const ROW = '[data-slot="item"]';
const ABOUT = `${marked('row')} [data-slot="item-content"]`;
const button = (words: string) => `button:text-is("${words}")`;

/** One of the members, and those of their row's buttons whose words are given. */
const member = (name: string, says: RegExp, film: Pick<Film, 'covers' | 'start' | 'play'>, also: string[] = []) =>
  isolated({
    ...film,
    path: '/settings/members',
    ready: ROW,
    world: page => answerSettings(page),
    names: { row: [ROW, name], next: [ROW, 'Jo Lindqvist'], change: ['[data-slot="item"] button', says] },
    parts: [ABOUT, `${marked('row')} ${marked('change')}`, ...also]
  });

/** Leaving or deleting the organisation, which goes on to the account's other one. */
const goes = (covers: string, words: string) =>
  isolated({
    covers: [covers],
    path: '/settings',
    ready: ROW,
    world: async page => {
      // Already the only one there will be, and read before the film: nothing it shows says otherwise.
      await answerOther(page, () => true);
      await answerSettings(page);
    },
    names: { row: [ROW, new RegExp(`^${words}`, 'u')], other: ['main header h1', 'Riverbank Trust'] },
    parts: [`${marked('row')} [data-slot="item-title"]`, `${marked('row')} button`, marked('other')],
    arrange: page => readAhead(page, '/organisations', marked('other'), marked('row')),
    start: [420, 120],
    play: async stage => {
      await stage.hold(0.4);
      await stage.click(`${marked('row')} button`, { ...press, seconds: 0.7 });
      await stage.hold(0.7);
      await stage.click(`${ALERT} ${button(words)}`, { ...press, seconds: 0.6 });
      await stage.hold(0.6);
      await answer(stage.page);
      await stage.page.waitForTimeout(500);
      await stage.hold(0.8);
      await stage.move([420, 160], 0.6);
      await stage.hold(1.1);
    }
  });

interface Field extends Pick<Film, 'covers' | 'start' | 'play'>, Partial<Pick<Film, 'viewport'>> {
  /** What else changes with it. */
  also?: string[];
}

/** One of the settings' fields, its label over it and its button under it. */
const field = (name: string, film: Field) =>
  isolated({
    ...film,
    path: '/settings',
    ready: `input[name="${name}"]`,
    world: page => answerSettings(page),
    parts: [`form:has(input[name="${name}"])`, ...(film.also ?? [])]
  });

export const area: Area = {
  films: {
    'settings-tabs': isolated({
      covers: ['settings-tabs'],
      path: '/settings',
      ready: 'h2:text-is("Name")',
      world: page => answerSettings(page),
      // Of each page, what it begins with.
      parts: ['[data-slot="tabs-list"]', '[data-slot="tabs"] ~ section:first-of-type > :first-child'],
      viewport: { width: 480, height: 420 },
      start: [330, 110],
      play: async stage => {
        const tab = (words: string) => `[data-slot="tabs-trigger"]:has-text("${words}")`;
        await stage.hold(0.4);
        await stage.click(tab('Members'), { ...press, seconds: 0.7 });
        await stage.page.waitForTimeout(300);
        await stage.hold(1.2);
        await stage.click(tab('Roles'), { ...press, seconds: 0.5 });
        await stage.page.waitForTimeout(300);
        await stage.hold(1.6);
      }
    }),
    'settings-roles': isolated({
      covers: ['settings-roles'],
      path: '/settings',
      ready: 'h2:text-is("Name")',
      world: page => answerSettings(page),
      parts: [
        '[data-slot="tabs-list"]',
        '[data-slot="tabs"] ~ section [data-slot="item"]:has([data-slot="item-footer"])'
      ],
      // A role somebody holds, and one that no one does: everyone's is as the first of them.
      without: [
        '[data-slot="tabs"] ~ section:has([data-slot="item-footer"]) > :first-child',
        '[data-slot="tabs"] ~ section [data-slot="item"]:has([data-slot="item-footer"]):first-child'
      ],
      viewport: { width: 480, height: 420 },
      start: [330, 110],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[data-slot="tabs-trigger"]:has-text("Roles")', { ...press, seconds: 0.7 });
        await stage.page.waitForTimeout(300);
        await stage.hold(2.2);
      }
    }),
    'settings-rename-organisation': field('name', {
      covers: ['settings-rename-organisation'],
      viewport: { width: 1280, height: 260 },
      also: ['[data-slot="sidebar-footer"] [data-slot="dropdown-menu-trigger"]'],
      start: [620, 160],
      play: async stage => {
        await stage.hold(0.4);
        await retype(stage, 'input[name="name"]', 'Simulo Wildlife Trust', 0.05);
        await stage.hold(0.3);
        await answered(stage, `${button('Save')} >> nth=0`, { held: 1.6 });
      }
    }),
    'settings-display-name': field('displayName', {
      covers: ['settings-display-name', 'ui-button-loading'],
      start: [420, 160],
      play: async stage => {
        await stage.hold(0.4);
        await retype(stage, 'input[name="displayName"]', 'Alex, night warden', 0.05);
        await stage.hold(0.3);
        await answered(stage, `form:has(input[name="displayName"]) ${button('Save')}`);
      }
    }),
    'settings-leave-organisation': goes('settings-leave-organisation', 'Leave'),
    'settings-delete-organisation': goes('settings-delete-organisation', 'Delete'),
    'settings-member-publisher': member('Priya Shah', /go(ing)? live$/u, {
      covers: ['settings-member-publisher'],
      start: [300, 130],
      play: async stage => {
        await stage.hold(0.4);
        await answered(stage, `${marked('row')} ${button('Let go live')}`, { seconds: 0.8, held: 1.1 });
        await answered(stage, `${marked('row')} ${button('Stop going live')}`, { seconds: 0.3 });
      }
    }),
    'settings-member-administrator': member('Sam Okafor', /go live$|administrator$/u, {
      covers: ['settings-member-administrator'],
      start: [300, 130],
      play: async stage => {
        await stage.hold(0.4);
        await answered(stage, `${marked('row')} ${button('Make administrator')}`, { seconds: 0.8, held: 1.1 });
        await answered(stage, `${marked('row')} ${button('Remove administrator')}`, { seconds: 0.3 });
      }
    }),
    // The row under it closes up the gap.
    'settings-remove-member': member(
      'Sam Okafor',
      /^Remove$/u,
      {
        covers: ['settings-remove-member'],
        start: [300, 180],
        play: async stage => {
          await stage.hold(0.4);
          await stage.click(`${marked('row')} ${button('Remove')}`, { ...press, seconds: 0.8 });
          await stage.hold(0.6);
          await answered(stage, `${ALERT} ${button('Remove')}`);
        }
      },
      [`${marked('next')} [data-slot="item-content"]`, `${marked('next')} ${marked('change')}`]
    ),
    'settings-invite': isolated({
      covers: ['settings-invite'],
      path: '/settings/members',
      ready: 'main a:has-text("Invite")',
      world: page => answerSettings(page),
      names: { invite: ['main section a', /^Invite$/u], row: [ROW, 'robin.hale'] },
      parts: [marked('invite'), ABOUT],
      start: [420, 130],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(marked('invite'), { ...press, seconds: 0.7 });
        await stage.hold(0.5);
        await stage.click(`${DIALOG} input`, { across: 0.75, down: 0.7, seconds: 0.5 });
        await stage.type('robin.hale@example.org', 0.05);
        await stage.hold(0.3);
        await answered(stage, `${DIALOG} button[type="submit"]`, { held: 1.5 });
      }
    }),
    'settings-cancel-invitation': isolated({
      covers: ['settings-cancel-invitation'],
      path: '/settings/members',
      ready: 'main a:has-text("Invite")',
      world: page => answerSettings(page),
      names: { row: [ROW, 'mei.chen'] },
      parts: [ABOUT, `${marked('row')} button`, 'main section [data-slot="empty"]'],
      start: [300, 130],
      play: async stage => {
        await stage.hold(0.4);
        await answered(stage, `${marked('row')} button`, { seconds: 0.8 });
      }
    })
  }
};
