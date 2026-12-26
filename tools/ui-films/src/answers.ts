import type { Page, Route } from 'playwright';

// What a film answers its app's requests with, where the made-up world has nothing to say: a write it takes, and what
// the world's lists say from then on. All of it is set up as the film opens, for its own page: films record side by side.

export type Json = string | number | boolean | null | undefined | Json[] | JsonObject;
export interface JsonObject {
  [name: string]: Json;
}

/** Says what a request is answered with, given what was sent with it. */
export type Reply = (sent: Json, url: URL) => Json;

/** The fields of what the page sent, to answer with. */
export const fields = (sent: Json) =>
  // SAFETY: every operation the films answer is sent a JSON object, or nothing.
  (sent ?? {}) as JsonObject;

const sentWith = (route: Route): Json => {
  try {
    // SAFETY: what the page sent, parsed as JSON.
    return route.request().postDataJSON() as Json;
  } catch {
    return null;
  }
};

const replyTo = (route: Route, reply: Reply, status = 200) =>
  route.fulfill({ status, json: reply(sentWith(route), new URL(route.request().url())) ?? null });

/** Answers every request by a method to a path, at once. */
export async function answer(page: Page, method: string, path: RegExp, reply: Reply, status = 200) {
  await page.route(path, route =>
    route.request().method() === method ? replyTo(route, reply, status) : route.fallback()
  );
}

/** Changes what the made-up world says at a path, each time it is asked: for a list that a write then changes. */
export async function change<Said extends Json>(page: Page, path: RegExp, how: (said: Said) => Json) {
  await page.route(path, async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    // SAFETY: the film names the operation's own answer, which the world checks against its contract.
    const said = (await response.json()) as Said;
    return route.fulfill({ response, json: how(said) });
  });
}

/** Answers held back: requests waiting for them, and films waiting for a request. */
interface Held {
  waiting: Route[];
  wanted: ((route: Route) => void)[];
  reply: Reply;
  status: number;
}

const held = new WeakMap<Page, Map<string, Held>>();

/**
 * Holds back the answer to a request until the film calls `letGo` with the same name, so what shows meanwhile, such as
 * a spinner, lasts as long as the film says.
 */
export async function holdBack(page: Page, name: string, method: string, path: RegExp, reply: Reply, status = 200) {
  const own: Held = { waiting: [], wanted: [], reply, status };
  held.set(page, (held.get(page) ?? new Map<string, Held>()).set(name, own));
  await page.route(path, async route => {
    if (route.request().method() !== method) return route.fallback();
    const wanted = own.wanted.shift();
    if (wanted) wanted(route);
    else own.waiting.push(route);
    return undefined;
  });
}

/** Lets the answer held back by this name go, once it has been asked for, and gives the page time to take it in. */
export async function letGo(page: Page, name: string) {
  const own = held.get(page)?.get(name);
  if (!own) throw new Error(`Nothing is held back as ${name}`);
  const route =
    own.waiting.shift() ??
    (await new Promise<Route>((done, failed) => {
      own.wanted.push(done);
      setTimeout(() => failed(new Error(`Nothing asked for ${name}`)), 8000);
    }));
  await replyTo(route, own.reply, own.status);
  await page.waitForTimeout(150);
}

/** What an operation is refused with. */
export const refusal = (error: string, description: string) => ({ error, error_description: description });

/** Runs in the page: names what a selector finds that says something, now and whenever the page changes. */
function keepNamed([film, selector, says]: readonly [string, string, RegExp]) {
  // Goes through all there are, each time: the page may have made them anew.
  const mark = () => {
    for (const element of document.querySelectorAll<HTMLElement>(selector)) {
      // Marked as it comes to say it, and no longer once it doesn't.
      const said = says.test(element.textContent ?? '');
      if (said && element.dataset.film !== film) element.dataset.film = film;
      if (!said && element.dataset.film === film) delete element.dataset.film;
    }
  };
  mark();
  const changes = { childList: true, subtree: true, characterData: true };
  new MutationObserver(mark).observe(document.body, changes);
}

/**
 * Keeps `data-film` set to a name on whatever a selector finds that says some words, as the page changes: a staging's
 * parts are plain CSS, which can't tell elements by their words.
 */
export const keepName = (page: Page, film: string, selector: string, says: string | RegExp = '') =>
  page.evaluate(keepNamed, [
    film,
    selector,
    says instanceof RegExp ? says : new RegExp(says.replaceAll(/[$()*+.?[\\\]^{|}]/gu, '\\$&'), 'u')
  ] as const);
