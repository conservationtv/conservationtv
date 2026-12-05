import type { Leg, LegReason } from '@/queries/plan';

// The plan in words (queries/plan.ts): who carries a leg, who watches it, and why one that cannot run cannot. One
// sentence for each reason the API names, so every page says the same thing of the same leg.

/** What the plan's IDs are called: devices, gateways and deliveries (named for their gateways), by ID. */
export type PlanNames = ReadonlyMap<string, string>;

const nameOf = (names: PlanNames, id: string | null, fallback: string) =>
  id === null ? fallback : (names.get(id) ?? fallback);

/** Why a leg cannot run, as a sentence. */
export function reasonText({ code, about }: LegReason, names: PlanNames): string {
  const sentences = {
    no_carrier: 'Nothing is placed to send it here: pin an agent that can reach both ends.',
    carrier_runs_no_gateway: `${nameOf(names, about, 'The pinned agent')} runs no gateway, so it has nothing to send from.`,
    camera_off: `${nameOf(names, about, 'Its camera')} is switched off.`,
    gateway_missing: 'Its gateway is no longer there.',
    gateway_accepts_nothing: `${nameOf(names, about, 'Its gateway')} is not published to.`,
    gateway_holds_another: `${nameOf(names, about, 'Its gateway')} holds one stream at a time, and already has another.`,
    feed_missing: 'The delivery that feeds it is no longer there.',
    feed_not_running: `What feeds it (${nameOf(names, about, 'another delivery')}) does not run.`,
    feed_carried_elsewhere: `What feeds it (${nameOf(names, about, 'another delivery')}) is carried by another device, which this agent cannot read from.`,
    publisher_needs_own_gateway:
      'An agent takes what is published to this stream only at the gateway it runs: publish to it there, or straight to this gateway.',
    no_agent: `${nameOf(names, about, 'Its output')} has no agent to make its programme.`
  } satisfies Record<LegReason['code'], string>;
  return sentences[code];
}

/** Who moves a leg, as a clause: "sent by Hide agent". */
export function carrierText(leg: Leg, names: PlanNames): string {
  if (leg.carrier === null) return 'nobody is placed to send it';
  if (leg.carrier.kind === 'external') return 'published from outside the organisation';
  const name = nameOf(names, leg.carrier.id, 'a device that is no longer there');
  if (leg.held) return `held by ${name}`;
  return leg.carrier.kind === 'agent' ? `sent by ${name}` : `sent by ${name}, pinned to it`;
}

/** Who reports whether a leg arrives, as a clause. */
export function observerText(leg: Leg, names: PlanNames): string {
  const { means, agentId } = leg.observer;
  if (means === 'none' || agentId === null) return 'nothing reports on it';
  const name = nameOf(names, agentId, 'an agent');
  if (means === 'stats') return `watched by ${name}, from the relays’ stats`;
  if (means === 'statsPage') return `watched by ${name}, from the relay’s stats page`;
  return `watched by ${name}`;
}
