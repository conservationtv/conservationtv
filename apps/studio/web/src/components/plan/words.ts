import type { Leg, LegReason } from '@/queries/plan';

// The plan in words (queries/plan.ts): who moves a leg, from what and to which gateway, who reports its health, and why one that cannot run cannot. One
// sentence for each reason the API names, so every page says the same thing of the same leg.

/** What the plan's IDs are called: devices, gateways and deliveries (named for their gateways), by ID. */
export type PlanNames = ReadonlyMap<string, string>;

const nameOf = (names: PlanNames, id: string | null, fallback: string) =>
  id === null ? fallback : (names.get(id) ?? fallback);

/** Why a leg cannot run, as a sentence. */
export function reasonText({ code, about }: LegReason, names: PlanNames): string {
  const sentences = {
    no_carrier: 'Nothing is placed to send it to this gateway: pin a connector that can reach both ends.',
    carrier_runs_no_gateway: `${nameOf(names, about, 'The pinned connector')} runs no gateway, so it has nothing to send from.`,
    camera_off: `${nameOf(names, about, 'Its camera')} is switched off.`,
    gateway_missing: 'Its gateway is no longer there.',
    gateway_accepts_nothing: `${nameOf(names, about, 'Its gateway')} is not published to.`,
    gateway_holds_another: `${nameOf(names, about, 'Its gateway')} holds one stream at a time, and already has another.`,
    gateway_takes_publishers_only: `${nameOf(names, about, 'Its gateway')} takes only what a publisher sends straight to it, or a copy from another gateway: not a camera’s stream from its source, or anything a device is pinned to send.`,
    pinned_cannot_send: `${nameOf(names, about, 'The device pinned to send it')} is a camera, which sends nothing: pin a connector or a browser.`,
    feed_sends_nothing_on: `Nothing is sent on from ${nameOf(names, about, 'the gateway it takes the stream from')}: it holds one stream, for readers there.`,
    feed_missing: 'The delivery it takes the stream from is no longer there.',
    feed_not_running: `The delivery it takes the stream from (${nameOf(names, about, 'another delivery')}) does not run.`,
    feed_carried_elsewhere: `The delivery it takes the stream from (${nameOf(names, about, 'another delivery')}) is sent by another device, which this connector cannot read from.`,
    publisher_needs_own_gateway:
      'A connector takes what is published to this stream only at the gateway it runs: publish to it there, or straight to this gateway.',
    no_agent: `${nameOf(names, about, 'Its output')} has no connector to make its programme.`
  } satisfies Record<LegReason['code'], string>;
  return sentences[code];
}

/** What a leg starts from, by name: a camera, another delivery's gateway, or an output. */
const sourceName = (leg: Leg, names: PlanNames) => {
  const fallbacks = {
    camera: 'its camera',
    delivery: 'another gateway',
    programme: 'its output',
    publisher: 'its publisher'
  } satisfies Record<Leg['from']['kind'], string>;
  return nameOf(names, leg.from.id, fallbacks[leg.from.kind]);
};

/** What an agent does to serve a leg at the gateway it runs, each end named. */
function servedText(leg: Leg, agent: string, gateway: string, names: PlanNames): string {
  const source = sourceName(leg, names);
  const sentences = {
    camera: `${agent} pulls it from ${source} and serves it at ${gateway}.`,
    delivery: `${agent} takes it from ${source} and serves it at ${gateway}.`,
    programme: `${agent} serves ${source}’s programme at ${gateway}.`,
    publisher: `${agent} serves at ${gateway} what is published to it.`
  } satisfies Record<Leg['from']['kind'], string>;
  return sentences[leg.from.kind];
}

/** What a device does to send a leg on to a gateway someone else runs, each end named. */
function sentText(leg: Leg, sender: string, gateway: string, names: PlanNames): string {
  const source = sourceName(leg, names);
  const sentences = {
    camera: `${sender} sends it from ${source} to ${gateway}.`,
    delivery: `${sender} sends it from ${source} to ${gateway}.`,
    programme: `${sender} sends ${source}’s programme to ${gateway}.`,
    publisher: `${sender} publishes it to ${gateway}.`
  } satisfies Record<Leg['from']['kind'], string>;
  return sentences[leg.from.kind];
}

/** Who moves a leg, from what and to which gateway, as a sentence: "Local agent sends it from A to B." */
export function carrierText(leg: Leg, names: PlanNames): string {
  const gateway = nameOf(names, leg.gatewayId, 'its gateway');
  if (leg.carrier === null) return `Nobody is placed to send it to ${gateway}.`;
  if (leg.carrier.kind === 'external') return `Whoever goes live publishes it straight to ${gateway}.`;
  const name = nameOf(names, leg.carrier.id, 'A device that is no longer there');
  if (leg.held) return servedText(leg, name, gateway, names);
  const sent = sentText(leg, name, gateway, names);
  return leg.carrier.kind === 'agent' ? sent : `${sent} It is pinned to ${name}.`;
}

/** Who reports a leg's health, as a sentence. */
export function observerText(leg: Leg, names: PlanNames): string {
  const { means, agentId } = leg.observer;
  if (means === 'none' || agentId === null) return 'Nothing reports its health.';
  const name = nameOf(names, agentId, 'a connector');
  if (means === 'stats') return `Health reported by ${name}, from the relays’ stats.`;
  if (means === 'statsPage') return `Health reported by ${name}, from the relay’s stats page.`;
  return `Health reported by ${name}.`;
}
