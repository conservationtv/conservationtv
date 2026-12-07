import type { CameraCommand } from '@conservationtv/cameras';
import {
  type ChatAudience,
  type ChatCommandReason,
  type CarryResult,
  inAudience,
  type StandardCommandName,
  type StandardTarget
} from '@conservationtv/chat';
import type { AgentReference } from '../cameras/grants.ts';
import type { ShowFacts } from '../shows/resolve.ts';
import type { ChatCommandAction } from './commands.ts';
import type { NamedCamera } from './resolve.ts';
import type { ShowChange } from './shows.ts';
import { planStandard } from './standard.ts';

interface Usable {
  audience: ChatAudience;
  cooldownSeconds: number;
}

export interface OwnCommand extends Usable {
  kind: 'own';
  id: string;
  action: ChatCommandAction;
  triggeredAt: Date | null;
}

export interface StandardUse extends Usable {
  kind: 'standard';
  name: StandardCommandName;
  target: StandardTarget;
  turns: ReadonlyMap<string, Date | null>;
}

/** The command as it is used. */
export type UsedCommand = OwnCommand | StandardUse;

export interface Rest {
  cooldownSeconds: number;
  triggeredAt: Date | null;
}

/** Everything a use is decided from, read before it is decided. */
export interface UseFacts {
  command: UsedCommand | undefined;
  roles: readonly ChatAudience[];
  /** The words that followed the command, in order. */
  words: readonly string[];
  /** The organisation's cameras as chat finds them: read only for a standard command. */
  cameras: readonly NamedCamera[];
  /** The agent that reaches each camera, by camera: one without is not in it. Read only for a camera command. */
  servingAgents: ReadonlyMap<string, AgentReference>;
  show: ShowFacts | undefined;
  now: Date;
}

export type Turn = OwnTurn | StandardTurn;

export interface OwnTurn {
  kind: 'own';
  commandId: string;
}

export interface StandardTurn {
  kind: 'standard';
  command: StandardCommandName;
  targetId: string;
}

/** What a use comes to before anything is written. */
export type Decision = NotRun | Run;

export interface NotRun {
  kind: 'notRun';
  reason: ChatCommandReason;
  reply: string | null;
  /** When the command's rest ends, while it rests; null when it doesn't, is gone, or rests per target not yet named. */
  restsUntil: Date | null;
}

export interface Run {
  kind: 'run';
  turn: Turn;
  effect: Effect;
}

/** What a use that runs does. */
export type Effect = Say | ShowCommand | Move;

export interface Say {
  kind: 'say';
  text: string;
}

export interface ShowCommand {
  kind: 'show';
  show: ShowFacts;
  change: ShowChange;
  text: string;
}

export interface Move {
  kind: 'move';
  camera: Pick<NamedCamera, 'id' | 'name'>;
  agent: AgentReference;
  commands: CameraCommand[];
  text: string;
}

export interface StandardPlan {
  kind: 'plan';
  targetId: string;
  effect: Effect;
}

export const notRun = (reason: ChatCommandReason, restsUntil: Date | null, reply: string | null = null): NotRun => ({
  kind: 'notRun',
  reason,
  reply,
  restsUntil
});

/**
 * Whether a viewer is told why their use came to nothing. Such a use spends nothing, so the cooldown can't bound how
 * often it is answered: only those trusted to moderate the chat are told, so no one else can have the broadcaster's
 * account post at their pace.
 */
export function toldWhy(roles: readonly ChatAudience[]): boolean {
  return inAudience('moderator', roles);
}

/** When the command's rest ends, while it rests at `now`: null when it never ran, or its rest is over. */
export function restsUntil(rest: Rest, now: Date): Date | null {
  if (rest.triggeredAt === null) return null;
  const until = new Date(rest.triggeredAt.getTime() + rest.cooldownSeconds * 1000);
  return until > now ? until : null;
}

export function decideUse(facts: UseFacts): Decision {
  const { command, now } = facts;
  if (command === undefined) return notRun('disabled', null);
  const ownRest = command.kind === 'own' ? restsUntil(command, now) : null;
  if (!inAudience(command.audience, facts.roles)) return notRun('audience', ownRest);
  const planned = plan(command, facts);
  if (planned.kind === 'notRun') {
    return { ...planned, reply: toldWhy(facts.roles) ? planned.reply : null, restsUntil: ownRest };
  }
  const rest = command.kind === 'own' ? ownRest : restOn(command, planned.targetId, now);
  if (rest !== null) return notRun('resting', rest);
  const turn: Turn =
    command.kind === 'own'
      ? { kind: 'own', commandId: command.id }
      : { kind: 'standard', command: command.name, targetId: planned.targetId };
  return { kind: 'run', turn, effect: planned.effect };
}

function restOn(command: StandardUse, targetId: string, now: Date): Date | null {
  const triggeredAt = command.turns.get(targetId) ?? null;
  return restsUntil({ cooldownSeconds: command.cooldownSeconds, triggeredAt }, now);
}

function plan(command: UsedCommand, facts: UseFacts): StandardPlan | NotRun {
  if (command.kind === 'own')
    return { kind: 'plan', targetId: command.id, effect: { kind: 'say', text: command.action.text } };
  return planStandard(command.name, facts);
}

export function settledReply(result: CarryResult, camera: string, carried: string, told: boolean): string | null {
  if (result === 'carried') return carried;
  if (!told) return null;
  if (result === 'held') return `Someone is controlling ${camera} right now.`;
  return `${camera} can't be moved right now.`;
}
