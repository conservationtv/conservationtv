import type { Page, Route } from 'playwright';
import { originOf } from './apps.ts';
import { ORGANISATION } from './studio.ts';

// The made-up organisation with a memory. The scenarios' API answers reads and refuses writes, so a film that changes
// something reads what it is about from there first, serves that itself from then on, and says what each write does to it.
// A write is answered only when the film says (`answer`), as film time and the network's don't pass together.

/* oxlint-disable typescript/no-explicit-any -- the API's own shapes, which the app holds them to as it reads them. */
type Json = any;

/** What a write changes, given its body and what its path matched, and what it answers: nothing for a 204. */
export type Write = (body: Json, path: string[]) => Json;

const API = () => `${originOf('studio')}/w/typical/organisations/${ORGANISATION}`;

/** An ID of the kind the API gives, for something a film makes. */
export const madeId = (n: number) => `019e8000-0000-7000-8000-${String(n).padStart(12, '0')}`;

/** When a film makes something: the moment its clock is at. */
export const MADE = '2026-06-01T10:30:00.000Z';

export class World {
  private readonly served = new Map<string, (body: Json) => Json>();
  private readonly writes: [string, RegExp, Write][] = [];
  private readonly held: (() => Promise<void>)[] = [];
  private readonly slow = new Set<string>();
  private busy = 0;

  private constructor() {}

  private static readonly all = new WeakMap<Page, World>();

  /** The world a page is in: a film's two takes may record at once, each in its own. */
  static of(page: Page): World {
    const world = World.all.get(page);
    if (!world) throw new Error('No world was made for it');
    return world;
  }

  /** Before the studio is opened, so nothing is read past it. */
  static async over(page: Page): Promise<World> {
    const world = new World();
    World.all.set(page, world);
    // What the films copy stays off the clipboard of whoever records them.
    await page.addInitScript(() => (navigator.clipboard.writeText = async () => undefined));
    // The organisation itself, whose path is '', and all under it.
    await page.route(new RegExp(`^${API()}(/|$)`, 'u'), route => world.handle(route));
    return world;
  }

  /** What the scenarios' API says at a path under the organisation, at a version of the operation. */
  static async read(path: string, version = 1): Promise<Json> {
    const response = await fetch(API() + path, { headers: { 'Operation-Version': String(version) } });
    if (!response.ok) throw new Error(`${path}: ${await response.text()}`);
    return response.json();
  }

  /** Answers reads of a path with what `say` gives each time, given its body for one that is a `POST /path`. */
  serve(path: string, say: (body: Json) => Json) {
    this.served.set(path, say);
  }

  /** What to do with a write: its method, and its path under the organisation with groups for what it names. */
  on(method: string, path: RegExp, write: Write) {
    this.writes.push([method, path, write]);
  }

  /** Has reads of a path wait for `answer` too, from now on, as over a slow connection. */
  wait(...paths: string[]) {
    paths.forEach(path => this.slow.add(path));
  }

  /** Answers everything waiting, and gives the page time to take it. */
  async answer() {
    this.slow.clear();
    for (const give of this.held.splice(0)) await give();
    await this.quiet();
  }

  /** Until nothing has been asked for a moment. */
  async quiet() {
    for (let still = 0; still < 4; still = this.busy > 0 ? 0 : still + 1)
      await new Promise(resolve => setTimeout(resolve, 25));
  }

  private async handle(route: Route) {
    const request = route.request();
    const path = decodeURIComponent(new URL(request.url()).pathname.split(ORGANISATION)[1]);
    const asked = request.method() === 'GET' ? path : `${request.method()} ${path}`;
    const say = this.served.get(asked);
    const write = this.writes.find(([method, at]) => method === request.method() && at.test(path));
    // A read the film serves or a write it takes is answered here, and anything else goes on to the made-up API.
    const give = async () => {
      this.busy += 1;
      try {
        if (say) await route.fulfill({ json: say(request.postDataJSON()) });
        else if (write) {
          const json = write[2](request.postDataJSON(), path.match(write[1])!.slice(1));
          await (json === undefined ? route.fulfill({ status: 204 }) : route.fulfill({ json }));
        } else await route.fallback();
      } catch (error) {
        // The page may be gone, or have stopped asking, by the time it is answered.
        if (!/closed|disposed|aborted/iu.test(String(error))) throw error;
      } finally {
        this.busy -= 1;
      }
    };
    if (write || this.slow.has(asked)) this.held.push(give);
    else await give();
  }
}

/** Answers all a page is waiting for. */
export const answer = (page: Page) => World.of(page).answer();

interface Reads {
  queryKey: string[];
}

/** What a page of the studio keeps of its reads: its TanStack Query cache. */
interface Cache {
  invalidateQueries: (filters?: Reads) => Promise<void>;
  setQueryData: (key: string[], data: Json) => void;
}

declare global {
  var filmCache: Cache | undefined;
}

/** Runs in the page: finds its cache, which its provider was given, from React's root down. */
function findCache() {
  if (globalThis.filmCache) return;
  const [, root] = Object.entries(document).find(([name]) => name.startsWith('__reactContainer$')) ?? [];
  const queue: Json[] = [root];
  for (let fiber = queue.pop(); fiber; fiber = queue.pop()) {
    const client = fiber.memoizedProps?.client;
    if (client?.getQueryCache) {
      globalThis.filmCache = client;
      return;
    }
    queue.push(...[fiber.sibling, fiber.child].filter(Boolean));
  }
  throw new Error('The page has no cache');
}

/** Has the page read again what it shows, as it does by itself every so often, and gives it time to. */
export async function reread(page: Page, ...queryKey: string[]) {
  await page.evaluate(findCache);
  await page.evaluate(queryKey => void globalThis.filmCache!.invalidateQueries({ queryKey }), queryKey);
  await World.of(page).quiet();
}

/** Tells the page what a read of its own says: for one that isn't of the API, such as an agent's. */
export async function tell(page: Page, queryKey: string[], data: Json) {
  await page.evaluate(findCache);
  await page.evaluate(([key, data]) => globalThis.filmCache!.setQueryData(key, data), [queryKey, data] as const);
}
