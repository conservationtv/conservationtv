import type { Page } from 'playwright';
import { answer, change, fields, holdBack, keepName, letGo, refusal, type Json, type JsonObject } from '../answers.ts';
import type { Area, Film } from '../film.ts';
import { answerPasskeys, unlock } from '../passkeys.ts';
import { nameOverview, openSite, ORGANISATION, OVERVIEW, OVERVIEW_REST } from '../studio.ts';

const viewport = { width: 800, height: 760 };
const clear = { across: 0.85, down: 0.75 };
const named = (film: string) => `[data-film="${film}"]`;
const button = (words: string) => `button:has-text("${words}")`;

/** Brings what a selector finds to the top of the page, a little below its edge, and waits for it to rest. */
async function scrollTo(page: Page, selector: string, above = 40) {
  await page
    .locator(selector)
    .first()
    .evaluate((element, room) => {
      const view = element.closest('[data-slot="scroll-area-viewport"]');
      const by = element.getBoundingClientRect().top - (view?.getBoundingClientRect().top ?? 0) - room;
      // By whole pixels, as the browser draws it.
      view?.scrollTo(0, Math.round(view.scrollTop + by));
    }, above);
  await page.waitForTimeout(300);
}

/** Your account, at one of its sections: the only part of it shown. */
async function openAccount(page: Page, says: string) {
  await openSite(page, '/account', 'h1');
  await keepName(page, 'section', 'main section', says);
  await scrollTo(page, named('section'));
}

/** What the films of a section of your account have in common. */
const section = {
  app: 'studio',
  viewport,
  start: [700, 420],
  staging: { parts: [{ at: named('section') }] }
} satisfies Partial<Film>;

const passkey = (id: string, name: string, deviceType: string): JsonObject => ({
  id,
  name,
  deviceType,
  credentialID: id,
  createdAt: '2026-05-02T09:00:00.000Z'
});

/** The account's passkeys, which adding and removing change. */
async function answerPasskeyList(page: Page, passkeys: JsonObject[]) {
  await answer(page, 'GET', /\/passkey\/list-user-passkeys/u, () => passkeys);
}

const INVITATION = '019e7a10-4c1e-7d02-8a3b-5f0f6f2f7a11';
const invitation: JsonObject = {
  id: INVITATION,
  organisation: { id: ORGANISATION, name: 'Simulo Sanctuary' },
  expiresAt: '2026-06-08T10:30:00.000Z',
  createdAt: '2026-06-01T09:30:00.000Z',
  needsCode: false
};
const INVITED = /\/w\/typical\/invitations\/[^/]+$/u;
const ACCEPT = /\/invitations\/[^/]+\/accept$/u;
const DECLINE = /\/invitations\/[^/]+\/decline$/u;

/** An invitation waiting for the account until it is answered, `accept` and `decline` held back; and what it is in. */
async function answerInvitation(page: Page, memberAlready: boolean) {
  let [waiting, member] = [true, memberAlready];
  await answer(page, 'GET', /\/w\/typical\/invitations$/u, () => ({ invitations: waiting ? [invitation] : [] }));
  await change(page, /\/w\/typical\/organisations$/u, said => (member ? said : { organisations: [] }));
  await holdBack(page, 'accept', 'POST', ACCEPT, sent => {
    [waiting, member] = [false, true];
    return { ...fields(sent), organisationId: ORGANISATION };
  });
  await holdBack(page, 'decline', 'POST', DECLINE, () => {
    waiting = false;
    return {};
  });
}

/** What the films of an emailed invitation's card have in common. */
const card = {
  app: 'studio',
  viewport,
  start: [640, 600],
  staging: { parts: [{ at: 'main:not(:has(main)) > [data-slot="card"]' }], nudge: [6, 4] }
} satisfies Partial<Film>;

const openLink = (page: Page) => openSite(page, `/invitations/${INVITATION}?code=film`, button('Accept'));

/** Accepting an invitation whose link can't be used: the card says why, and offers a way on. */
const refused = (error: string, status: number, onward?: string): Film => ({
  ...card,
  covers: ['invitation-link-outcomes'],
  open: async page => {
    await answer(page, 'GET', INVITED, () => ({ ...invitation, needsCode: true }));
    await holdBack(page, 'accept', 'POST', ACCEPT, () => refusal(error, 'Refused.'), status);
    await openLink(page);
  },
  play: async stage => {
    await stage.hold(0.3);
    await stage.click(button('Accept'), clear);
    await stage.hold(0.6);
    await letGo(stage.page, 'accept');
    await stage.hold(0.6);
    if (onward) await stage.move(await stage.at(`main :is(a, button):has-text("${onward}")`, 0.9, 0.8), 0.6);
    else await stage.move([640, 560], 0.6);
    await stage.hold(1.1);
  }
});

const OTHER = '019a4b7c-52d0-7c11-9a0e-2d1c7b9e4f20';
const other = { id: OTHER, name: 'Riverbank Trust' };

interface OrganisationsSaid extends JsonObject {
  organisations: JsonObject[];
}

/** Has the made-up world answer for a second organisation too: the first one's things, under its name. */
async function answerOther(page: Page) {
  await change<OrganisationsSaid>(page, /\/w\/typical\/organisations$/u, ({ organisations }) => ({
    organisations: [...organisations, { ...organisations[0], ...other }]
  }));
  await page.route(new RegExp(`/w/typical/organisations/${OTHER}(/|$)`, 'u'), async route => {
    // What every studio film is answered, whatever the organisation.
    if (/\/(access|setup|controller|frames)$/u.test(route.request().url())) return route.fallback();
    const response = await route.fetch({ url: route.request().url().replace(OTHER, ORGANISATION) });
    const body = (await response.text()).replaceAll(ORGANISATION, OTHER).replaceAll('Simulo Sanctuary', other.name);
    return route.fulfill({ response, body });
  });
}

const picked = (id: string) => `[data-slot="dropdown-menu-content"] a[href$="${id}"]`;

export const area: Area = {
  films: {
    'account-save-name': {
      ...section,
      covers: ['account-save-name'],
      open: async page => {
        let name: Json = 'Alex Morgan';
        await change<JsonObject>(page, /\/w\/typical\/account$/u, said => ({ ...said, name }));
        const saved = (sent: Json) => {
          name = fields(sent).name;
          return { ...fields(sent), id: 'account', email: 'alex.morgan@example.org', emailVerified: true };
        };
        await holdBack(page, 'save', 'PATCH', /\/w\/typical\/account$/u, saved);
        await openAccount(page, 'Profile');
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('input[autocomplete="name"]', { across: 0.5 });
        await stage.hold(0.25);
        await stage.type('-Reed', 0.11);
        await stage.click(`${named('section')} ${button('Save')}`, { ...clear, seconds: 0.7 });
        await stage.hold(0.6);
        await letGo(stage.page, 'save');
        await stage.move([420, 330], 0.6);
        await stage.hold(1);
      }
    },
    'account-add-passkey': {
      ...section,
      covers: ['account-add-passkey'],
      open: async page => {
        const passkeys = [passkey('office', 'Office desktop', 'singleDevice')];
        await answerPasskeyList(page, passkeys);
        await answerPasskeys(page);
        await answer(page, 'POST', /\/passkey\/verify-registration/u, () => {
          passkeys.push(passkey('laptop', 'Laptop', 'multiDevice'));
          return passkeys[1];
        });
        await openAccount(page, 'Passkeys');
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.click('input[placeholder="Laptop"]', { across: 0.5 });
        await stage.hold(0.2);
        await stage.type('Laptop', 0.1);
        await stage.click(button('Add passkey'), { ...clear, seconds: 0.6 });
        await stage.hold(0.9);
        await unlock(stage.page);
        await stage.hold(0.4);
        await stage.move([420, 390], 0.6);
        await stage.hold(1);
      }
    },
    'account-remove-passkey': {
      ...section,
      covers: ['account-remove-passkey'],
      open: async page => {
        const passkeys = [
          passkey('office', 'Office desktop', 'singleDevice'),
          passkey('laptop', 'Laptop', 'multiDevice')
        ];
        await answerPasskeyList(page, passkeys);
        await holdBack(page, 'remove', 'POST', /\/passkey\/delete-passkey/u, () => {
          passkeys.shift();
          return { status: true };
        });
        await openAccount(page, 'Passkeys');
      },
      play: async stage => {
        const remove = `${named('section')} ${button('Remove')}`;
        for (const wait of [0.7, 0.5]) {
          await stage.hold(0.35);
          await stage.click(remove, { ...clear, seconds: 0.6 });
          await stage.hold(wait);
          await letGo(stage.page, 'remove');
        }
        await stage.hold(0.3);
        await stage.move([700, 420], 0.6);
        await stage.hold(1);
      }
    },
    'account-open-organisation': {
      ...section,
      covers: ['account-open-organisation'],
      start: [420, 640],
      staging: { parts: [{ at: named('section') }, { at: OVERVIEW }] },
      open: async page => {
        await openAccount(page, 'The organisations you’re in');
        await scrollTo(page, named('section'), 200);
        await nameOverview(page);
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(`${named('section')} [data-slot="item"]`, 0.5, 0.7), 0.7);
        await stage.hold(0.5);
        await stage.press();
        await stage.page.waitForTimeout(400);
        await stage.hold(0.8);
        await stage.move(OVERVIEW_REST, 0.6);
        await stage.hold(1);
      }
    },
    'invitation-accept-from-list': {
      ...section,
      covers: ['invitation-accept-from-list'],
      start: [480, 690],
      staging: { parts: [{ at: named('section') }, { at: '[data-slot="dialog-content"]' }, { at: OVERVIEW }] },
      open: async page => {
        await answerInvitation(page, false);
        await openSite(page, '/organisations', button('Accept'));
        await keepName(page, 'section', 'main section', 'Organisations that have invited');
        await nameOverview(page);
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(`${named('section')} ${button('Accept')}`, clear);
        await stage.hold(1);
        await stage.click(`[data-slot="dialog-content"] ${button('Join')}`, clear);
        await stage.hold(0.6);
        await letGo(stage.page, 'accept');
        await stage.page.waitForTimeout(500);
        await stage.hold(0.6);
        await stage.move(OVERVIEW_REST, 0.6);
        await stage.hold(1);
      }
    },
    'invitation-decline-from-list': {
      ...section,
      covers: ['invitation-decline-from-list'],
      start: [420, 700],
      open: async page => {
        await answerInvitation(page, true);
        await openAccount(page, 'Invitations to your account');
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(`${named('section')} ${button('Decline')}`, { ...clear, seconds: 0.8 });
        await stage.hold(0.7);
        await letGo(stage.page, 'decline');
        await stage.hold(0.4);
        await stage.move([420, 700], 0.7);
        await stage.hold(1);
      }
    },
    'invitation-link-accept': {
      ...card,
      covers: ['invitation-link-accept'],
      staging: { ...card.staging, parts: [...card.staging.parts, { at: OVERVIEW }] },
      open: async page => {
        await answerInvitation(page, true);
        await answer(page, 'GET', INVITED, () => ({ ...invitation, needsCode: true }));
        await openLink(page);
        await nameOverview(page);
      },
      play: async stage => {
        await stage.hold(0.8);
        await stage.click(button('Accept'), { ...clear, seconds: 0.7 });
        await stage.hold(0.7);
        await letGo(stage.page, 'accept');
        await stage.page.waitForTimeout(500);
        await stage.hold(0.6);
        await stage.move(OVERVIEW_REST, 0.6);
        await stage.hold(1);
      }
    },
    'invitation-link-decline': {
      ...card,
      covers: ['invitation-link-decline'],
      open: async page => {
        await answerInvitation(page, true);
        await answer(page, 'GET', INVITED, () => ({ ...invitation, needsCode: true }));
        await openLink(page);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(button('Decline'), { ...clear, seconds: 0.7 });
        await stage.hold(0.6);
        await letGo(stage.page, 'decline');
        await stage.hold(0.3);
        await stage.move([640, 560], 0.7);
        await stage.hold(1.1);
      }
    },
    'invitation-already-in': refused('already_member', 409, 'Open'),
    'invitation-expired': refused('invitation_expired', 410, 'Go to the studio'),
    'invitation-wrong-code': refused('invalid_invitation_code', 403),
    'invitation-not-open': refused('not_found', 404, 'Go to the studio'),
    'organisation-switch': {
      app: 'studio',
      covers: ['organisation-switch'],
      viewport: { width: 1280, height: 480 },
      start: [420, 145],
      staging: {
        parts: [
          { at: '[data-slot="sidebar"]' },
          { at: '[data-slot="dropdown-menu-content"]' },
          { at: 'main header h1' }
        ]
      },
      open: async page => {
        await answerOther(page);
        await openSite(page, `/organisations/${ORGANISATION}`, 'h1');
      },
      play: async stage => {
        // The heading runs on across the page, past its words.
        stage.aim([290, 240], 2);
        await stage.hold(0.3);
        await stage.click('[data-slot="sidebar-footer"] [data-slot="dropdown-menu-trigger"]', { across: 0.8 });
        await stage.hold(0.7);
        await stage.click(picked(OTHER), { across: 0.8, down: 0.7 });
        await stage.page.waitForTimeout(400);
        await stage.hold(0.6);
        await stage.move([420, 145], 0.7);
        await stage.hold(1);
      }
    },
    'organisation-create': {
      app: 'studio',
      covers: ['organisation-create'],
      viewport,
      start: [660, 420],
      staging: { parts: [{ at: named('page') }] },
      open: async page => {
        let step: Json = null;
        await answer(page, 'GET', /\/setup$/u, () => ({ step }));
        await answer(page, 'GET', /\/agents$/u, () => ({ agents: [] }));
        await holdBack(page, 'create', 'POST', /\/w\/typical\/organisations$/u, () => {
          step = 'connector';
          return { id: ORGANISATION, name: 'Hillside Sanctuary', createdAt: '2026-06-01T10:30:00.000Z' };
        });
        await openSite(page, '/organisations/new', 'form');
        // The form, and then getting started in its place.
        await keepName(page, 'page', 'main header:has(h1), main form, main nav[aria-label="Steps"], main nav + div');
      },
      play: async stage => {
        await stage.look(named('page'));
        await stage.hold(0.3);
        await stage.click('input[placeholder="Hillside Sanctuary"]', { across: 0.6 });
        await stage.hold(0.2);
        await stage.type('Hillside Sanctuary', 0.05);
        await stage.click(button('Create organisation'), { across: 0.92, down: 0.8, seconds: 0.7 });
        await stage.hold(0.6);
        await letGo(stage.page, 'create');
        await stage.page.waitForTimeout(500);
        await stage.hold(0.4);
        await stage.look(named('page'));
        await stage.move([240, 560], 0.7);
        await stage.hold(1.2);
      }
    },
    'organisation-none-yet': {
      app: 'studio',
      covers: ['organisation-none-yet'],
      viewport,
      start: [690, 330],
      staging: { parts: [{ at: named('page') }] },
      open: async page => {
        await answerInvitation(page, false);
        await openSite(page, '/organisations', button('Accept'));
        await keepName(page, 'page', 'main [data-slot="empty"], main section, main header:has(h1), main form');
      },
      play: async stage => {
        await stage.hold(0.9);
        await stage.click('main a:has-text("Start an organisation")', { across: 0.88, down: 0.8, seconds: 0.8 });
        await stage.page.waitForTimeout(400);
        await stage.hold(0.6);
        await stage.move([690, 330], 0.7);
        await stage.hold(1);
      }
    }
  }
};
