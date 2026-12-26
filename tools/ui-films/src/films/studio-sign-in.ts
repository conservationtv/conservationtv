import type { Page } from 'playwright';
import { answer, holdBack, letGo, type Json } from '../answers.ts';
import type { Area, Film } from '../film.ts';
import { answerPasskeys, unlock } from '../passkeys.ts';
import type { Stage, Staging } from '../stage.ts';
import { nameOverview, openArriving, openSite, OVERVIEW, OVERVIEW_REST } from '../studio.ts';

const EMAIL = 'alex.morgan@example.org';
const CODE = '482617';

const WHEN = '2026-06-01T10:30:00.000Z';
const USER = {
  id: '0195a1d9-0018-7bce-87f9-fd220272b18f',
  name: 'Alex Morgan',
  email: EMAIL,
  emailVerified: true,
  image: null,
  createdAt: WHEN,
  updatedAt: WHEN
};
const SESSION = {
  session: {
    id: 'session',
    userId: USER.id,
    token: 'token',
    expiresAt: '2026-06-08T10:30:00.000Z',
    createdAt: WHEN,
    updatedAt: WHEN,
    ipAddress: null,
    userAgent: null
  },
  user: USER
};

/** Has nobody be signed in until what it returns is called. */
async function signedOut(page: Page) {
  let session: Json = null;
  await answer(page, 'GET', /\/auth\/get-session/u, () => session);
  return () => {
    session = SESSION;
  };
}

/** What each film of the sign-in card starts from. */
interface Start {
  /** Whether this browser has signed accounts in before: one by a passkey, one by an emailed code. */
  remembers?: boolean;
  /** Whether it can keep a passkey, and so offers to. */
  offers?: boolean;
}

/** Opens a page signed out, with the answers signing in is held back by: `send`, `code` and `passkey`. */
async function openSignedOut(page: Page, { remembers = false, offers = false }: Start = {}) {
  const signIn = await signedOut(page);
  const signedIn = () => {
    signIn();
    return { token: 'token', user: USER };
  };
  await holdBack(page, 'send', 'POST', /\/auth\/email-otp\/send/u, () => ({ success: true }));
  await holdBack(page, 'code', 'POST', /\/auth\/sign-in\/email-otp/u, signedIn);
  await answer(page, 'POST', /\/passkey\/verify-authentication/u, () => ({
    session: { id: 'session' },
    ...signedIn()
  }));
  await answerPasskeys(page, offers);
  const accounts = [
    { email: EMAIL, credentialIds: ['cGFzc2tleQ'] },
    { email: 'night.team@example.org', credentialIds: [] }
  ];
  if (remembers)
    await page.addInitScript(known => localStorage.setItem('studio.accounts', JSON.stringify(known)), accounts);
}

const submit = 'main button[type="submit"]';
const button = (words: string) => `main button:has-text("${words}")`;
const clear = { across: 0.82, down: 0.75 };

/** What the films of the card have in common. */
const card = {
  app: 'studio',
  viewport: { width: 800, height: 760 },
  start: [640, 640],
  staging: { parts: [{ at: 'main > div' }], nudge: [6, 4] }
} satisfies Partial<Film>;

/** The card, and the overview it gives way to. */
const cardThenStudio: Staging = {
  parts: [{ at: 'main > div:not(.contents, [aria-hidden])' }, { at: OVERVIEW }],
  nudge: [6, 4]
};

/** Goes through the email step, to the code. */
async function toCode(page: Page) {
  await page.locator('input[type="email"]').fill(EMAIL);
  await page.locator(submit).click();
  await letGo(page, 'send');
  await page.locator('[data-input-otp]').waitFor();
  await page.waitForTimeout(1200);
}

/** Watches the studio open where the card was. */
async function studioOpens(stage: Stage) {
  await stage.page.waitForTimeout(500);
  await stage.hold(0.6);
  await stage.move(OVERVIEW_REST, 0.6);
  await stage.hold(1);
}

export const area: Area = {
  films: {
    'sign-in-entrance': {
      ...card,
      covers: ['signin-entrance'],
      staging: { parts: [{ at: 'main > div' }], noPointer: true },
      open: async page => {
        await signedOut(page);
        await openArriving(page, '/sign-in', 'main svg');
      },
      play: async stage => {
        await stage.hold(4);
      }
    },
    'sign-in-email': {
      ...card,
      covers: ['signin-email'],
      open: async page => {
        await openSignedOut(page);
        await openSite(page, '/sign-in', submit);
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.click('input[type="email"]', { across: 0.5 });
        await stage.hold(0.25);
        await stage.type(EMAIL, 0.05);
        await stage.click(submit, clear);
        await stage.hold(0.6);
        await letGo(stage.page, 'send');
        await stage.move([640, 640], 0.7);
        await stage.hold(1);
      }
    },
    'sign-in-code': {
      ...card,
      covers: ['signin-code'],
      open: async page => {
        await openSignedOut(page, { offers: true });
        await openSite(page, '/sign-in', submit);
        await toCode(page);
      },
      play: async stage => {
        await stage.hold(1.1);
        await stage.type(CODE, 0.2);
        await stage.hold(0.6);
        await letGo(stage.page, 'code');
        await stage.hold(1.8);
      }
    },
    'sign-in-remember-device': {
      ...card,
      covers: ['signin-remember-device'],
      staging: cardThenStudio,
      open: async page => {
        await openSignedOut(page, { offers: true });
        await openSite(page, '/sign-in', submit);
        await toCode(page);
        await page.keyboard.type(CODE.slice(0, 5));
        await nameOverview(page);
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.type(CODE.slice(5));
        await stage.hold(0.2);
        await letGo(stage.page, 'code');
        await stage.hold(1.2);
        await stage.click(button('Keep me logged in'), { ...clear, seconds: 0.7 });
        await stage.hold(0.9);
        await unlock(stage.page);
        await studioOpens(stage);
      }
    },
    'sign-in-account-chooser': {
      ...card,
      covers: ['signin-account-chooser'],
      open: async page => {
        await openSignedOut(page, { remembers: true });
        await openArriving(page, '/sign-in', 'main svg');
      },
      play: async stage => {
        await stage.hold(1.8);
        await stage.move(await stage.at(button('night.team'), 0.7, 0.7), 0.7);
        await stage.hold(0.5);
        await stage.move(await stage.at(button(EMAIL), 0.7, 0.7), 0.5);
        await stage.hold(1);
      }
    },
    'sign-in-passkey': {
      ...card,
      covers: ['signin-passkey'],
      staging: cardThenStudio,
      open: async page => {
        await openSignedOut(page, { remembers: true });
        await openSite(page, '/sign-in', button(EMAIL));
        await nameOverview(page);
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(button(EMAIL), { across: 0.7, down: 0.7, seconds: 0.8 });
        await stage.hold(1.1);
        await unlock(stage.page);
        await studioOpens(stage);
      }
    },
    'sign-in-remembered-code': {
      ...card,
      covers: ['signin-remembered-code'],
      open: async page => {
        await openSignedOut(page, { remembers: true });
        await openSite(page, '/sign-in', button(EMAIL));
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(button('night.team'), { across: 0.7, down: 0.7, seconds: 0.8 });
        await stage.hold(0.2);
        await letGo(stage.page, 'send');
        await stage.move([640, 640], 0.7);
        await stage.hold(1.2);
      }
    },
    'sign-in-different-account': {
      ...card,
      covers: ['signin-different-account'],
      open: async page => {
        await openSignedOut(page, { remembers: true });
        await openSite(page, '/sign-in', button(EMAIL));
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(button('Use a different account'), { ...clear, seconds: 0.8 });
        await stage.hold(0.3);
        await stage.move([640, 640], 0.6);
        await stage.hold(1);
      }
    },
    'device-approve': {
      ...card,
      covers: ['device-approve'],
      open: async page => {
        await answer(page, 'GET', /\/auth\/device\?/u, () => ({ user_code: 'K7QWP3XM', status: 'pending' }));
        await holdBack(page, 'approve', 'POST', /\/auth\/device\/approve/u, () => ({ success: true }));
        await openSite(page, '/device', submit);
      },
      play: async stage => {
        await stage.hold(0.3);
        await stage.click('main [data-slot="input-otp-slot"]', { seconds: 0.7 });
        await stage.hold(0.3);
        await stage.type('k7qwp3xm', 0.13);
        await stage.hold(0.2);
        await stage.click(button('Approve'), { ...clear, seconds: 0.7 });
        await stage.hold(0.8);
        await letGo(stage.page, 'approve');
        await stage.move([640, 640], 0.7);
        await stage.hold(1);
      }
    },
    'device-sign-in-first': {
      ...card,
      covers: ['device-sign-in-first'],
      open: async page => {
        await openSignedOut(page);
        await openSite(page, '/device', submit);
        await toCode(page);
      },
      play: async stage => {
        await stage.hold(1);
        await stage.type(CODE, 0.16);
        await stage.hold(0.6);
        await letGo(stage.page, 'code');
        await stage.hold(2);
      }
    }
  }
};
