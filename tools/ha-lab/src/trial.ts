import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { Ran } from './boat.ts';
import { type NodeName, RESULTS_DIR } from './config.ts';
import { type Faults, faults } from './faults.ts';
import { type Impact, impact, readSink, SETTLED_SECONDS, steady } from './observe.ts';
import { type LabState, readState, type Studio, studioOf } from './state.ts';
import { notReady, repair, type Roles, roles } from './site.ts';
import { gatewayEndpoints, outputDevice, studio, transitionsSince, type Transition } from './studio.ts';

// One trial: the lab steady, a fault, the programme watched at the sink (and the studio's view of the site) until it
// has looked right again for SETTLED_SECONDS or the trial runs out, the lab put back, and a record written.

export interface Lab {
  state: LabState;
  studio: Studio;
  faults: Faults;
}

export function lab(): Lab {
  const state = readState();
  return { state, studio: studioOf(state), faults: faults(state) };
}

/** What a fault's action answers: its script's result (one per node it ran on), or nothing for a studio call. */
export type Acted = Ran | Ran[] | void;

/** The cause of a fault undone, some seconds after it. */
export interface Restore {
  after: number;
  act: (lab: Lab, roles: Roles) => Promise<Acted>;
}

export interface TrialSpec {
  experiment: string;
  /** What breaks, given who holds each job at the time. */
  fault: (lab: Lab, roles: Roles) => Promise<Acted>;
  /** The node whose agent log is kept: the one the fault is on. */
  node?: (roles: Roles) => NodeName;
  /** Undo the cause after this many seconds (a camera back, a cable back in), if the fault has one. */
  restore?: Restore;
  /** The longest the trial watches after the fault. Default 90: three times the downtime allowed. */
  watchSeconds?: number;
  /** The least: a fault whose effect comes late (a hang) mustn't end the trial before it shows. Default 12. */
  minWatchSeconds?: number;
}

export interface TimelineEntry {
  at: number;
  what: string;
}

/** A health transition as a record keeps it: its subject named, its time after the fault, its unhealthy checks. */
export interface TransitionRecord extends Pick<Transition, 'subjectId' | 'at' | 'health' | 'activity'> {
  after: number;
  checks: string;
}

export interface TrialRecord {
  experiment: string;
  trial: number;
  startedAt: string;
  /** Who held each job when the fault came. */
  roles: Roles;
  /** Seconds after the fault: when the cause was undone. */
  restoredAt: number | null;
  /** How long the programme was out: from the first moment it looked wrong to the last. Null if it never recovered. */
  downtime: number | null;
  impact: Impact;
  /** The recovery counted from the cause being undone, where it was. */
  recoveredAfterRestore: number | null;
  /** The studio: when its health first said something on the site was wrong, and about what (a transition). */
  detectedAfter: number | null;
  detectedSubject: string | null;
  timeline: TimelineEntry[];
  transitions: TransitionRecord[];
  agentLog?: string;
  labRestored: boolean;
  notes: string[];
}

const RUN_ID = process.env.HALAB_RUN ?? new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
const trialCounts = new Map<string, number>();

function log(message: string) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`);
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Waits until the site is ready for a fault (the programme steady, every agent asking), up to `timeoutSeconds`. */
export async function untilReady(lab: Lab, timeoutSeconds: number): Promise<boolean> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    const why = await notReady(lab.state, lab.studio);
    if (why.length === 0) return true;
    if (Date.now() > deadline) {
      log(`not ready: ${why.join(', ')}`);
      return false;
    }
    await wait(3000);
  }
}

/** Names for the lab's subjects in records: the studio's ids are opaque. */
function namer(s: Studio): (id: string) => string {
  const names = new Map<string, string>();
  for (const [node, agent] of Object.entries(s.agents)) names.set(agent!.id, node);
  for (const [camera, id] of Object.entries(s.cameras)) names.set(id, `camera ${camera}`);
  for (const [camera, id] of Object.entries(s.streams)) names.set(id, `stream ${camera}`);
  names.set(s.outputId, 'output');
  names.set(s.forwardId, 'forward');
  names.set(s.channelId, 'channel');
  names.set(s.networkId, 'network');
  names.set(s.gatewayId, 'gateway');
  return id => {
    for (const [key, name] of names) if (id.includes(key)) return id.replace(key, name);
    return id;
  };
}

/** A trial under way: what it was given, who held each job at the fault, and its clock and records so far. */
interface Running {
  spec: TrialSpec;
  lab: Lab;
  n: number;
  held: Roles;
  /** When the fault began (ms). */
  t0: number;
  name: (id: string) => string;
  timeline: TimelineEntry[];
  notes: string[];
  /** Seconds since the fault began. */
  at: () => number;
  /** Adds a timeline entry now, and logs it. */
  mark: (what: string) => void;
}

/** Counts the trial, waits for the site to be ready, notes who holds each job, and starts the clock. */
async function begin(spec: TrialSpec): Promise<Running> {
  const l = lab();
  const n = (trialCounts.get(spec.experiment) ?? 0) + 1;
  trialCounts.set(spec.experiment, n);
  const timeline: TimelineEntry[] = [];
  const name = namer(l.studio);

  log(`${spec.experiment} #${n}: waiting for the site to be ready`);
  if (!(await untilReady(l, 300))) throw new Error('The site is not ready before the trial');
  const held = await roles(l.studio);

  const t0 = Date.now();
  const at = () => (Date.now() - t0) / 1000;
  const mark = (what: string) => {
    timeline.push({ at: at(), what });
    log(`${spec.experiment} #${n} +${at().toFixed(1)}s ${what}`);
  };
  return { spec, lab: l, n, held, t0, name, timeline, notes: [], at, mark };
}

/** Marks `value` on the timeline if it differs from what was last seen of `what`, and remembers it. */
function see(run: Running, seen: Map<string, string>, what: string, value: string): void {
  if (value !== seen.get(what)) run.mark(`${what}: ${value}`);
  seen.set(what, value);
}

/** Notes what the studio says of the site: where the gateway is reached, and who holds each job. */
async function seeStudio(run: Running, seen: Map<string, string>): Promise<void> {
  const s = run.lab.studio;
  try {
    // Each is marked when it changes. A read that throws skips the reads after it for this round (noted below);
    // a network the API refuses is passed over.
    see(run, seen, 'gateway endpoints', (await gatewayEndpoints(s)).join(' ') || 'none');
    const network = await studio().organisations.networks.get.v1({ id: s.organisationId, networkId: s.networkId });
    if (!(network instanceof Error)) see(run, seen, 'active agent', run.name(network.activeAgent?.id ?? 'none'));
    see(run, seen, 'output device', run.name((await outputDevice(s)) ?? 'none'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    run.notes.push(`studio read failed: ${message.slice(0, 200)}`);
  }
}

// Whether the watch can end: the cause is undone (where it is to be), the least watch and the settling time after
// the fault and after the restore have passed, and the programme is steady. Then it waits long enough past that for
// the record's own judgement to see the settled stretch whole.
async function settled(run: Running, restoredAt: number | null): Promise<boolean> {
  const { spec } = run;
  const actionsDone = !spec.restore || restoredAt !== null;
  const earliest = Math.max(SETTLED_SECONDS + 2, spec.minWatchSeconds ?? 12, (restoredAt ?? 0) + SETTLED_SECONDS + 2);
  if (!actionsDone || run.at() <= earliest) return false;
  const now = await steady(run.lab.state);
  if (!now.ok) return false;
  run.mark('programme steady');
  await wait(4000);
  return true;
}

/**
 * Watches the site every two seconds until the programme has settled or `deadline` (ms) passes, undoing the cause
 * when it is due. Answers when the cause was undone (seconds after the fault), or null if it wasn't.
 */
async function watch(run: Running, deadline: number): Promise<number | null> {
  const { spec } = run;
  let restoredAt: number | null = null;
  const seen = new Map<string, string>();
  while (Date.now() < deadline) {
    // Each round: the cause undone once it is due, the studio's view noted, and the watch ended once settled.
    await wait(2000);
    if (spec.restore && restoredAt === null && run.at() >= spec.restore.after) {
      await spec.restore.act(run.lab, run.held);
      restoredAt = run.at();
      run.mark('restored');
    }
    await seeStudio(run, seen);
    if (await settled(run, restoredAt)) break;
  }
  return restoredAt;
}

/** The studio's health transitions from five seconds before the fault, with subjects named and unhealthy checks listed. */
async function transitionRecords(run: Running): Promise<TransitionRecord[]> {
  const transitions = await transitionsSince(run.lab.studio, run.t0 - 5000);
  return transitions.map(t => ({
    subjectId: run.name(t.subjectId),
    at: t.at,
    after: (Date.parse(t.at) - run.t0) / 1000,
    health: t.health,
    activity: t.activity,
    checks: t.findings
      .filter(f => f.health !== 'healthy')
      .map(f => `${f.check}: ${f.summary}`)
      .join('; ')
  }));
}

/** Repairs the site and waits for it to be ready again, noting if it isn't and if a job changed hands. Answers whether it is ready. */
async function putBack(run: Running): Promise<boolean> {
  const { held, notes } = run;
  await repair(run.lab.faults);
  run.mark('repaired');
  const labRestored = await untilReady(run.lab, 420);
  if (!labRestored) notes.push('the site was not ready again within 7 minutes of its repair');
  const after = await roles(run.lab.studio).catch(() => undefined);
  if (after && (after.gateway !== held.gateway || after.publisher !== held.publisher))
    notes.push(`moved: gateway ${held.gateway} → ${after.gateway}, publisher ${held.publisher} → ${after.publisher}`);
  return labRestored;
}

/** How long the programme was out: null if it never recovered, zero if it never looked wrong. */
function downtimeOf(result: Impact): number | null {
  if (result.recoveredAfter === null) return null;
  return result.firstBadAfter === null ? 0 : result.recoveredAfter - result.firstBadAfter;
}

/** The recovery counted from the cause being undone: null if it wasn't undone, or the programme never recovered. */
function recoveredAfterRestoreOf(result: Impact, restoredAt: number | null): number | null {
  if (result.recoveredAfter === null || restoredAt === null) return null;
  return Math.max(0, result.recoveredAfter - restoredAt);
}

/** Appends the record to the run's trials.jsonl, and logs its summary. */
function keep(record: TrialRecord): void {
  const result = record.impact;
  const dir = join(RESULTS_DIR, RUN_ID);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, 'trials.jsonl'), `${JSON.stringify(record)}\n`);
  log(
    `${record.experiment} #${record.trial}: DOWN ${record.downtime ?? 'never recovered'}s (bad from +${result.firstBadAfter ?? '-'}s to +${result.recoveredAfter ?? '?'}s), ` +
      `no frames ${result.noFramesSeconds}s, still ${result.stillSeconds}s, frozen cells ${result.frozenSeconds.join('/')}s` +
      (record.recoveredAfterRestore === null ? '' : `, ${record.recoveredAfterRestore}s after restore`)
  );
}

// One trial, in order: the fault, the watch (until settled or out of time), what the sink and the studio saw, the
// site repaired, and the record written. The recovery after the restore is only counted where the cause was undone.
// A site that doesn't come back fails the trial after its record is kept, so later trials don't measure a broken lab.
export async function runTrial(spec: TrialSpec): Promise<TrialRecord> {
  const run = await begin(spec);
  const { held, t0 } = run;
  await spec.fault(run.lab, held);
  run.mark(`fault (gateway ${held.gateway}, publisher ${held.publisher})`);

  const deadline = t0 + (spec.watchSeconds ?? 90) * 1000;
  const restoredAt = await watch(run, deadline);
  const end = Date.now();
  if (end >= deadline) run.mark('watch ran out');

  const events = await readSink(run.lab.state, t0 - 5000, end);
  const result = impact(events, t0, end);
  const transitions = await transitionRecords(run);
  const firstBad = transitions.find(t => t.after >= 0 && (t.health === 'unhealthy' || t.health === 'degraded'));
  const agentLog = spec.node ? await run.lab.faults.agentLog(spec.node(held), t0 - 2000) : undefined;

  const labRestored = await putBack(run);

  const record: TrialRecord = {
    experiment: spec.experiment,
    trial: run.n,
    startedAt: new Date(t0).toISOString(),
    roles: held,
    restoredAt,
    downtime: downtimeOf(result),
    impact: result,
    recoveredAfterRestore: recoveredAfterRestoreOf(result, restoredAt),
    detectedAfter: firstBad?.after ?? null,
    detectedSubject: firstBad?.subjectId ?? null,
    timeline: run.timeline,
    transitions,
    agentLog,
    labRestored,
    notes: run.notes
  };
  keep(record);
  if (!labRestored)
    throw new Error('The site did not come back after its repair; later trials would measure a broken lab');
  return record;
}

export const TRIALS = Number(process.env.HALAB_TRIALS ?? 1);
