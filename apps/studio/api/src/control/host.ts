import { DurableObject, tracing } from 'cloudflare:workers';
import { z } from 'zod';
import { trustedTransaction } from '../db/transaction.ts';
import { workerEnvironment } from '../env/bindings.ts';
import { withEnvironment } from '../env/env.ts';
import { syncOrganisationShows } from '../shows/pokes.ts';
import { decide, type Site, standsBy, TAKEOVER_AFTER_MS } from './decide.ts';
import type { Attendance, Changed } from './objects.ts';
import { applyMoves, recordCommands, selectSite } from './site.ts';

// One organisation's controller: an object per organisation, named by its ID, and the one place that decides which
// device holds which piece of work and says why. The plan (src/plan) is its opposite: stateless, it says what each
// device does given those decisions; this holds the state the plan cannot derive, which is who is answering.
//
// Every agent keeps a WebSocket open to it and is heard on it every few seconds. An agent that only holds work sends
// `ping`, which the runtime answers itself without waking the object. An agent that stands by for something sends
// `watch` instead, which does wake it: that is the clock. On each, the object decides whether the standby takes over
// (src/control/decide.ts) from what the database says of the site and how long each agent has gone unheard, and makes
// the move in the database (src/control/site.ts), where the plan reads it. Nothing runs in the background: an
// organisation with no standby never wakes its object for a heartbeat, and a takeover needs only the standby and this
// object.
//
// The clock, where nobody stands by: every agent sends `watch` in place of a `ping` once in a while, as often as its
// role says (`tick`: a minute for each agent attending, so the object is woken about once a minute however many there
// are), and so does every member's page following it. On each, and whenever anyone connects or asks who is attending,
// the object notices who has gone (`notice`): an agent unheard for `GONE_AFTER_MS`, of which the organisation's health
// object is told (src/health/organisation-host.ts), so everything the agent reported ends as of when it was last heard.
// That is what lets agents report seldom while nothing changes: their opinions hold for as long as they attend. No
// alarm is set: with nobody connected there is nobody to tell, and readers work staleness out for themselves.
//
// What it is told: that something changed (`announce`, after any configuration change has committed and after its own
// moves), on which it reads the site again, records who holds what, tells the agents it concerns to ask for their
// configuration now (those running an output that follows the show, for a change to one show; every agent otherwise),
// and tells everyone watching; and that a subject's health changed (`healthChanged`, from the organisation's health
// object), on which the organisation's shows look again and everyone watching is told. Announcements that arrive
// while one is being made are made together, once.
//
// What it keeps is little: the site as last read, in memory; for each agent whose socket closed, when (`closed:<id>`),
// so one that has gone is known to have been gone since then; and which agents the health object has been told are
// gone (`gone:<id>`); and which agents have ever attended (`attended:<id>`). An agent that has attended, with neither a
// socket nor a closing time, is given one, now, the first time that is noticed (`closings`): a deploy drops every
// socket at once without saying so, and nothing is taken over until the agents have had as long as ever to come back.
// The time is stored, not held in memory, as the object hibernates between ticks and would count from nothing on each.
// One that has never attended is not taken as unheard at all: it is an agent from before the controller, or one whose
// network carries no WebSockets, and its silence here says nothing of whether it is working. Nothing is taken from it,
// and nothing it reported is ended, until it has attended once.

/** How long an agent may go unheard before what it reported is ended: long enough to dial again after a deploy. */
const GONE_AFTER_MS = 30_000;
/** How often the object is woken where nobody stands by, in all: each of `n` agents sends `watch` every `n` of these. */
const TICK_SECONDS = 60;
/** The least time between looks for opinions that lapsed by themselves. */
const LOOK_EVERY_MS = 60_000;

/** What an agent's socket carries through hibernation. */
const AgentAttachmentSchema = z.object({
  agentId: z.string(),
  /** When it connected, or last sent `watch`: the runtime keeps when it last sent `ping`. */
  heardAt: z.number(),
  /** The role it was last sent, so it is sent again only when it changes. */
  role: z.string().optional()
});
type AgentAttachment = z.output<typeof AgentAttachmentSchema>;

const WATCHER_TAG = 'watcher';
const ORGANISATION_KEY = 'organisationId';

/** What sockets are sent. */
const CONFIGURATION = JSON.stringify({ type: 'configuration' });
const CHANGED = JSON.stringify({ type: 'changed' });
const role = (watch: boolean, tick: number) => JSON.stringify({ type: 'role', watch, tick });

function agentTag(agentId: string): string {
  return `agent:${agentId}`;
}

function closedKey(agentId: string): string {
  return `closed:${agentId}`;
}

function goneKey(agentId: string): string {
  return `gone:${agentId}`;
}

function attendedKey(agentId: string): string {
  return `attended:${agentId}`;
}

/** When each agent that has attended and has no socket open lost its last, or was first noticed without one. */
type Closings = ReadonlyMap<string, number>;

/** What an agent's socket carries; undefined for a watcher's, which carries nothing. */
function attachmentOf(socket: WebSocket): AgentAttachment | undefined {
  const parsed = AgentAttachmentSchema.safeParse(socket.deserializeAttachment());
  return parsed.success ? parsed.data : undefined;
}

function send(socket: WebSocket, message: string) {
  try {
    socket.send(message);
  } catch {
    // A socket that has gone is found gone by its close.
  }
}

/**
 * The agents a change to `showIds` concerns: those running, or standing by for, an output that follows one of them,
 * as the site was (`before`) or is. Undefined, for every agent, when how it was is not known: a show deleted takes its
 * outputs' following with it.
 */
function following(showIds: ReadonlySet<string>, before: Site | undefined, site: Site): Set<string> | undefined {
  if (before === undefined) return undefined;
  const agents = new Set<string>();
  for (const output of [...before.outputs, ...site.outputs]) {
    if (output.showId === null || !showIds.has(output.showId)) continue;
    agents.add(output.deviceId);
    if (output.standbyDeviceId !== null) agents.add(output.standbyDeviceId);
  }
  return agents;
}

export class OrganisationControlHost extends DurableObject<Env> {
  /** What is being done in turn, which the next waits for. */
  private turn: Promise<unknown> = Promise.resolve();
  /** The site as last read; read again when something changed. */
  private site: Site | undefined;
  /** Whether the shows are being poked, and whether something changed meanwhile, so they are poked once more. */
  private poking = false;
  private pokeAgain = false;
  /** What has been announced and not yet told: undefined for nothing, `all` for a change that may concern anyone. */
  private announced: Set<string> | 'all' | undefined;
  /** Which agents the health object has been told are gone; read from storage once. */
  private gone: Set<string> | undefined;
  /** Which agents have ever attended; read from storage once. */
  private attended: Set<string> | undefined;
  /** When opinions that lapsed by themselves were last looked for. */
  private lookedAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async announce(changed?: Changed): Promise<void> {
    // What is announced is added to what waits to be told: a show to the shows, unless everything already waits.
    const showId = changed?.showId;
    if (showId === undefined || this.announced === 'all') this.announced = 'all';
    else this.announced = (this.announced ?? new Set<string>()).add(showId);
    await this.inTurn(async organisationId => {
      // Whatever was announced while the turns before this ran is told now, once: the rest find nothing left to tell.
      const announced = this.announced;
      if (announced === undefined) return;
      this.announced = undefined;
      const before = this.site;
      this.site = undefined;
      const site = await this.read(organisationId);
      await this.tell(organisationId, announced === 'all' ? undefined : following(announced, before, site));
    });
  }

  async healthChanged(): Promise<void> {
    const organisationId = await this.organisationId();
    if (organisationId === undefined) return;
    this.pokeShows(organisationId);
    this.tellWatchers();
  }

  async attendance(): Promise<Attendance[]> {
    const attending = await this.inTurn(async organisationId => {
      const site = await this.read(organisationId);
      const now = Date.now();
      const closings = await this.closings(now);
      await this.notice(organisationId, site, closings, now);
      return site.agents.map(agent => {
        const quiet = this.quiet(agent.id, closings, now);
        const heard = this.heard(agent.id) !== undefined || closings.has(agent.id);
        const quietSeconds = heard ? Math.round(quiet / 1000) : null;
        return { deviceId: agent.id, attending: quiet < TAKEOVER_AFTER_MS && heard, quietSeconds };
      });
    });
    return attending ?? [];
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    const { pathname } = new URL(request.url);
    const agentId = /\/agent\/([^/]+)$/u.exec(pathname)?.[1];
    const [client, server] = Object.values(new WebSocketPair());
    if (agentId === undefined) {
      this.ctx.acceptWebSocket(server!, [WATCHER_TAG]);
      this.ctx.waitUntil(this.look().catch(() => undefined));
      return new Response(null, { status: 101, webSocket: client });
    }
    this.ctx.acceptWebSocket(server!, [agentTag(agentId)]);
    server!.serializeAttachment({ agentId, heardAt: Date.now() } satisfies AgentAttachment);
    await this.ctx.storage.delete(closedKey(agentId));
    await this.attend(agentId);
    const told = this.inTurn(async organisationId => {
      const site = await this.read(organisationId);
      this.tellRoles(site);
      const now = Date.now();
      const closings = await this.closings(now);
      await this.notice(organisationId, site, closings, now);
      this.tellWatchers();
    });
    // The socket is the agent's whether or not the site could be read: it is told its part on the next announcement.
    this.ctx.waitUntil(told.catch(() => undefined));
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * `watch`: from an agent, which is heard, takes over what it should if it stands by for anything, and is the clock;
   * from a member's page, which is only the clock. (`ping` never arrives here.)
   */
  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message !== 'watch') return;
    const attachment = attachmentOf(socket);
    if (attachment === undefined) {
      await this.look().catch(() => undefined);
      return;
    }
    socket.serializeAttachment({ ...attachment, heardAt: Date.now() } satisfies AgentAttachment);
    send(socket, 'pong');
    try {
      await this.inTurn(async organisationId => {
        await this.consider(organisationId, attachment.agentId);
        const site = await this.read(organisationId);
        const now = Date.now();
        const closings = await this.closings(now);
        await this.notice(organisationId, site, closings, now);
      });
    } catch (error) {
      console.warn(JSON.stringify({ event: 'control_failed', agentId: attachment.agentId, cause: String(error) }));
    }
  }

  /** An agent's socket closed: it is gone from then, unless another of its sockets is open. */
  async webSocketClose(socket: WebSocket): Promise<void> {
    const attachment = attachmentOf(socket);
    try {
      socket.close(1000, 'Closed');
    } catch {
      // Already closed.
    }
    if (attachment === undefined) return;
    const others = this.ctx.getWebSockets(agentTag(attachment.agentId)).filter(other => other !== socket);
    if (others.some(other => other.readyState === WebSocket.OPEN)) return;
    await this.ctx.storage.put(closedKey(attachment.agentId), Date.now());
    this.tellWatchers();
  }

  /** Notice who has gone, in turn: the clock, from a member's page. */
  private async look(): Promise<void> {
    await this.inTurn(async organisationId => {
      const site = await this.read(organisationId);
      const now = Date.now();
      const closings = await this.closings(now);
      await this.notice(organisationId, site, closings, now);
    });
  }

  /**
   * Tell the organisation's health object of each agent that has gone, unheard for `GONE_AFTER_MS`, so what it reported
   * ends as of when it was last heard; and forget that of each that is back. One that could not be told is told the
   * next time. Now and then, the health object is also asked to notice what lapsed by itself.
   */
  private async notice(organisationId: string, site: Site, closings: Closings, now: number): Promise<void> {
    const gone = await this.goneAgents();
    const health = this.ctx.exports.OrganisationHealthHost.getByName(organisationId);
    let changed = false;
    for (const agent of site.agents) {
      // One back within a takeover's time is no longer gone; one unheard for long enough, and not yet told of, is.
      const quiet = this.quiet(agent.id, closings, now);
      if (quiet < TAKEOVER_AFTER_MS && gone.has(agent.id)) {
        gone.delete(agent.id);
        await this.ctx.storage.delete(goneKey(agent.id));
        changed = true;
      }
      if (quiet < GONE_AFTER_MS || gone.has(agent.id)) continue;
      try {
        await health.gone(agent.id, now - quiet);
        gone.add(agent.id);
        await this.ctx.storage.put(goneKey(agent.id), now - quiet);
        changed = true;
        console.log(JSON.stringify({ event: 'agent_gone', organisationId, agentId: agent.id, quietMs: quiet }));
      } catch (error) {
        console.warn(JSON.stringify({ event: 'gone_untold', agentId: agent.id, cause: String(error) }));
      }
    }
    if (changed) this.tellWatchers();
    if (now - this.lookedAt < LOOK_EVERY_MS) return;
    this.lookedAt = now;
    this.ctx.waitUntil(health.look().catch(() => undefined));
  }

  private async goneAgents(): Promise<Set<string>> {
    if (this.gone !== undefined) return this.gone;
    const kept = await this.ctx.storage.list<number>({ prefix: 'gone:' });
    this.gone = new Set([...kept.keys()].map(key => key.slice('gone:'.length)));
    return this.gone;
  }

  /** What the standby that asked takes over, made and announced. */
  private async consider(organisationId: string, agentId: string): Promise<void> {
    const site = await this.read(organisationId);
    const now = Date.now();
    const closings = await this.closings(now);
    const moves = decide(site, agentId, id => this.quiet(id, closings, now));
    if (moves.length === 0) return;
    const made = await this.inOwnEnvironment(() =>
      trustedTransaction(() => applyMoves(organisationId, moves), { name: 'control.move' })
    );
    // Read again even when nothing was made: what was decided from was not how things are.
    this.site = undefined;
    for (const move of made) console.log(JSON.stringify({ event: 'takeover', organisationId, ...move }));
    // A show's read says which streams each output's agent can reach, so the shows look again, as after a command.
    if (made.length > 0) this.pokeShows(organisationId);
    await this.tell(organisationId);
  }

  /**
   * Record who holds what, tell `agents` to ask for their configuration (every agent, when not said which), and tell
   * everyone watching.
   */
  private async tell(organisationId: string, agents?: ReadonlySet<string>): Promise<void> {
    const site = await this.read(organisationId);
    await this.inOwnEnvironment(() =>
      trustedTransaction(() => recordCommands(organisationId, site), { name: 'control.record' })
    );
    this.tellRoles(site);
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = attachmentOf(socket);
      if (attachment === undefined) continue;
      if (agents === undefined || agents.has(attachment.agentId)) send(socket, CONFIGURATION);
    }
    this.tellWatchers();
  }

  /** Send each agent its role, if it is not the one it was last sent. */
  private tellRoles(site: Site) {
    const sockets = this.ctx.getWebSockets().flatMap(socket => {
      const attachment = attachmentOf(socket);
      return attachment === undefined ? [] : [{ socket, attachment }];
    });
    const attending = new Set(sockets.map(({ attachment }) => attachment.agentId));
    const tick = TICK_SECONDS * Math.max(1, attending.size);
    for (const { socket, attachment } of sockets) {
      const told = role(standsBy(site, attachment.agentId), tick);
      if (attachment.role === told) continue;
      send(socket, told);
      socket.serializeAttachment({ ...attachment, role: told } satisfies AgentAttachment);
    }
  }

  private tellWatchers() {
    for (const socket of this.ctx.getWebSockets(WATCHER_TAG)) send(socket, CHANGED);
  }

  /** The site, read if it has not been since something changed. */
  private async read(organisationId: string): Promise<Site> {
    if (this.site !== undefined) return this.site;
    const site = await this.inOwnEnvironment(() =>
      trustedTransaction(() => selectSite(organisationId), { name: 'control.site' })
    );
    this.site = site;
    return site;
  }

  /**
   * When each agent with no socket open lost its last. One that has attended but whose closing was never said is kept
   * as closing at `now`: it is unheard from here on, however often this object hibernates before it is back.
   */
  private async closings(now: number): Promise<Closings> {
    const kept = await this.ctx.storage.list<number>({ prefix: 'closed:' });
    const closings = new Map([...kept].map(([key, at]) => [key.slice('closed:'.length), at]));
    const attended = await this.attendedAgents();
    for (const agentId of attended) {
      if (closings.has(agentId) || this.heard(agentId) !== undefined) continue;
      closings.set(agentId, now);
      await this.ctx.storage.put(closedKey(agentId), now);
    }
    return closings;
  }

  private async attendedAgents(): Promise<Set<string>> {
    if (this.attended !== undefined) return this.attended;
    const kept = await this.ctx.storage.list<true>({ prefix: 'attended:' });
    this.attended = new Set([...kept.keys()].map(key => key.slice('attended:'.length)));
    return this.attended;
  }

  /** Keep that the agent has attended, so its silence from then on is taken as silence. */
  private async attend(agentId: string): Promise<void> {
    const attended = await this.attendedAgents();
    if (attended.has(agentId)) return;
    attended.add(agentId);
    await this.ctx.storage.put(attendedKey(agentId), true);
  }

  /** When the agent was last heard on a socket still open, if it has one. */
  private heard(agentId: string): number | undefined {
    const sockets = this.ctx.getWebSockets(agentTag(agentId));
    if (sockets.length === 0) return undefined;
    return Math.max(...sockets.map(socket => this.heardOn(socket)));
  }

  /** When a socket last carried word: its last `ping`, which the runtime keeps, or its last `watch` or its opening. */
  private heardOn(socket: WebSocket): number {
    const answered = this.ctx.getWebSocketAutoResponseTimestamp(socket);
    const attachment = attachmentOf(socket);
    return Math.max(answered === null ? 0 : answered.getTime(), attachment === undefined ? 0 : attachment.heardAt);
  }

  /**
   * How long the agent has gone unheard: since its last word, or its last socket closing. Not at all, for one that has
   * never attended: nothing is known of it here, so nothing is concluded from its silence.
   */
  private quiet(agentId: string, closings: Closings, now: number): number {
    const since = this.heard(agentId) ?? closings.get(agentId);
    return since === undefined ? 0 : now - since;
  }

  /** Sync the organisation's shows beside the turns; while they are being synced, once more after. */
  private pokeShows(organisationId: string) {
    if (this.poking) {
      this.pokeAgain = true;
      return;
    }
    this.poking = true;
    const poke = async () => {
      try {
        do {
          this.pokeAgain = false;
          await this.inOwnEnvironment(() => syncOrganisationShows(organisationId));
        } while (this.pokeAgain);
      } finally {
        this.poking = false;
      }
    };
    this.ctx.waitUntil(poke());
  }

  /** Run `step` in an environment of its own, with a connection of its own. */
  private async inOwnEnvironment<Result>(step: () => Promise<Result>): Promise<Result> {
    const { exports } = this.ctx;
    const context = { exports, waitUntil: (task: Promise<unknown>) => this.ctx.waitUntil(task), tracing };
    const { environment, close } = workerEnvironment(this.env, context);
    try {
      return await withEnvironment(environment, step);
    } finally {
      await close();
    }
  }

  /** Run `step` once everything before it has finished. Undefined when the object doesn't know its organisation. */
  private inTurn<Result>(step: (organisationId: string) => Promise<Result>): Promise<Result | undefined> {
    const run = this.turn.then(async () => {
      const organisationId = await this.organisationId();
      if (organisationId === undefined) return undefined;
      return step(organisationId);
    });
    this.turn = run.catch(() => undefined);
    return run;
  }

  /** Which organisation this is: the name it was reached by, kept for when the runtime does not say. */
  private async organisationId(): Promise<string | undefined> {
    const name = this.ctx.id.name;
    if (name === undefined) return this.ctx.storage.get<string>(ORGANISATION_KEY);
    const kept = await this.ctx.storage.get<string>(ORGANISATION_KEY);
    if (kept !== name) await this.ctx.storage.put(ORGANISATION_KEY, name);
    return name;
  }
}
