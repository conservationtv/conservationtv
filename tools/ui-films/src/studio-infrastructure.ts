import type { Page } from 'playwright';
import { MADE, madeId, World } from './studio-world.ts';

// What the organisation's cameras run on, which its Infrastructure films change: networks, agents, gateways, devices,
// who publishes, and how each is doing.

export const HILLTOP = '019ca766-05a2-7ec5-8424-40a77930a081';
export const HILLTOP_PI = '019ccc6f-daad-7601-953f-32b356f4e85a';

/** What the world's lists say, read anew for each film, for it to change before the page is opened and after. */
export class Site {
  readonly world: World;
  private readonly lists: Record<string, Listed[]>;
  /** Says to the page that something changed, once it follows the organisation's controller. */
  private says: (() => void) | undefined;

  private constructor(world: World, lists: Record<string, Listed[]>) {
    this.world = world;
    this.lists = lists;
  }

  static async over(page: Page): Promise<Site> {
    const world = await World.over(page);
    const [networks, agents, gateways, devices, streams, status] = await Promise.all([
      World.read('/networks'),
      World.read('/agents'),
      World.read('/gateways'),
      World.read('/devices', 2),
      World.read('/streams', 2),
      World.read('/status')
    ]);
    const lists = { ...networks, ...agents, ...gateways, ...devices, ...streams, subjects: status.subjects };
    const site = new Site(world, lists);
    for (const name of ['networks', 'agents', 'gateways', 'devices', 'streams'])
      world.serve(`/${name}`, () => ({ [name]: lists[name] }));
    world.serve('/status', () => ({ ...status, subjects: lists.subjects }));
    // What is particular to agents goes first: the first to match a write takes it.
    site.keepAgents();
    for (const name of ['networks', 'agents', 'gateways', 'devices']) site.keep(name);
    await page.routeWebSocket(/\/controller\/follow/u, socket => {
      site.says = () => socket.send('changed');
    });
    return site;
  }

  list(name: string): Listed[] {
    return this.lists[name];
  }

  find(name: string, id: string): Listed {
    const found = this.lists[name].find(each => each.id === id);
    if (!found) throw new Error(`No ${id} in ${name}`);
    return found;
  }

  /** Leaves only some of a list, in the order given. */
  only(name: string, ...ids: string[]) {
    this.lists[name] = ids.map(id => this.find(name, id));
  }

  /** Adds to a list, at its end. */
  add(name: string, listed: Listed) {
    this.lists[name].push(listed);
  }

  /** Adds an agent, which hasn't said yet where it can be reached. */
  addAgent(agent: ReturnType<typeof agentOf>) {
    this.add('agents', agent);
    this.world.serve(`/devices/${agent.id}/addresses`, () => ({ addresses: [] }));
  }

  /** How something reports it is doing from now on, and why; `tell` says so to the page. */
  judge(subjectId: string, status: string, reasons: string[] = []) {
    const subject = this.lists.subjects.find(each => each.subjectId === subjectId);
    const said = { subjectId, status, own: status, health: status, reasons };
    if (subject) Object.assign(subject, said);
    else this.lists.subjects.push({ ...this.lists.subjects[0], ...said });
  }

  tell() {
    if (!this.says) throw new Error('The page does not follow its controller');
    this.says();
  }

  /** An agent is a device too, which has its name, and one of each network's is its active one. */
  private keepAgents() {
    this.world.on('PUT', /^\/networks\/([^/]+)\/active-agent$/u, ({ agentId }, [id]) => {
      for (const agent of this.lists.agents) if (agent.networkId === id) agent.active = agent.id === agentId;
      return Object.assign(this.find('networks', id), { activeAgent: agentId ? { id: agentId } : null });
    });
    this.world.on('PATCH', /^\/devices\/([^/]+)$/u, (body, [id]) => {
      const agent = this.lists.agents.find(each => each.id === id);
      if (agent) Object.assign(agent.device, body);
      return Object.assign(this.find('devices', id), body);
    });
    this.world.on('POST', /^\/agents$/u, ({ name, networkId, priority }) => {
      const made = agentOf(madeId(7), name, { networkId, priority });
      this.addAgent(made);
      return made;
    });
  }

  /** Takes what is added to a list, changed in it and removed from it. */
  private keep(name: string) {
    this.world.on('POST', new RegExp(`^/${name}$`, 'u'), body => {
      // What a relay is given is never read back.
      const { credentials: _, ...given } = body;
      const made = { settings: {}, tls: null, builtin: false, ...given, id: madeId(7), createdAt: MADE };
      this.lists[name] = [...this.lists[name], made];
      return made;
    });
    const one = new RegExp(`^/${name}/([^/]+)$`, 'u');
    this.world.on('PATCH', one, (body, [id]) => Object.assign(this.find(name, id), body));
    this.world.on('DELETE', one, (_, [id]) => {
      this.lists[name] = this.lists[name].filter(each => each.id !== id);
    });
  }
}

/** An agent as the API lists it, standing by unless told otherwise. */
export const agentOf = (
  id: string,
  name: string,
  more: Partial<Record<'networkId', string> & Record<'priority', number>> = {}
) => {
  const { networkId = HILLTOP, priority = 0 } = more;
  const device = { name, createdAt: MADE, publicKey: 'made-up', kind: 'agent', networkId };
  return { id, active: false, networkId, priority, device: { ...device, publicId: id.slice(-4).repeat(16) } };
};

/* oxlint-disable typescript/no-explicit-any -- the API's own shapes, which the app holds them to as it reads them. */
/** One of the things a list has. */
export type Listed = any;
