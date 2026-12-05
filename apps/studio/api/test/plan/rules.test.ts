import { catalogue, recording, rule, RuleError } from '@conservationtv/rules';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { plannedStatus } from '../../src/health/status.ts';
import { agentPlans } from '../../src/plan/duties.ts';
import { plan } from '../../src/plan/plan.ts';
import { proposeStream } from '../../src/plan/propose.ts';
import {
  CopyCarrierRule,
  HeardRule,
  HeldRule,
  OnwardDeliveryRule,
  PLAN_RULES,
  RefusalRule
} from '../../src/plan/rules.ts';
import {
  cameraStream,
  conservationtv,
  delivery,
  facts,
  forbids,
  hideAgent,
  hideGateway,
  publisherStream,
  relay,
  stops
} from './fixtures.ts';

const DoubleRule = rule({
  id: 'test.double',
  title: 'Twice a number',
  description: 'The number, doubled.',
  input: z.object({ value: z.number() }),
  output: z.number().max(10),
  run: ({ value }) => value * 2
});

describe('rule', () => {
  it('is called as a function, and says what it is', () => {
    expect(DoubleRule({ value: 2 })).toBe(4);
    expect(DoubleRule.id).toBe('test.double');
    expect(DoubleRule.title).toBe('Twice a number');
  });

  it('refuses an input its schema does not allow, before it runs', () => {
    // @ts-expect-error a rule's input is its schema's
    expect(() => DoubleRule({ value: 'two' })).toThrow(RuleError);
  });

  it('refuses to give what its output schema does not allow', () => {
    expect(() => DoubleRule({ value: 6 })).toThrow(/invalid output/u);
  });

  it('records each rule that finishes, innermost first, only while something records', () => {
    const { result, decisions } = recording(() => DoubleRule({ value: 1 }) + DoubleRule({ value: 2 }));
    expect(result).toBe(6);
    expect(decisions).toEqual([
      { rule: 'test.double', outcome: 2 },
      { rule: 'test.double', outcome: 4 }
    ]);
    expect(recording(() => 0).decisions).toEqual([]);
  });

  it('lists rules with their schemas, and refuses two with one ID', () => {
    const [entry] = catalogue([DoubleRule]);
    expect(entry).toMatchObject({ id: 'test.double', title: 'Twice a number', input: { type: 'object' } });
    expect(() => catalogue([DoubleRule, DoubleRule])).toThrow(/Two rules/u);
  });
});

describe('the plan’s rules', () => {
  it('are each listed once, with a title and a description', () => {
    const entries = catalogue(PLAN_RULES);
    expect(entries).toHaveLength(PLAN_RULES.length);
    for (const entry of entries) {
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(20);
    }
  });

  it('decide alone, from plain values', () => {
    expect(HeldRule({ carrier: { kind: 'external', id: null }, hostAgentId: 'agent' })).toBe(true);
    expect(HeldRule({ carrier: { kind: 'agent', id: 'other' }, hostAgentId: 'agent' })).toBe(false);
    expect(CopyCarrierRule({ feed: null, hostAgentId: 'agent' })).toEqual({ kind: 'agent', id: 'agent' });
    expect(CopyCarrierRule({ feed: null, hostAgentId: null })).toBeNull();
  });

  it('are recorded on each leg they decided, with what they gave', () => {
    const site = delivery('site', hideGateway.id);
    const onward = delivery('onward', conservationtv.id, { feedDeliveryId: 'site' });
    const { legs } = plan(facts({ streams: [cameraStream('hide', [site, onward])] }));
    const decided = legs.find(leg => leg.id === 'onward')?.decisions ?? [];
    expect(decided.map(decision => decision.rule)).toEqual([
      'carrier.copy',
      'carrier',
      'held',
      'observer',
      'reasons.place',
      'reasons.fit',
      'reasons.feed'
    ]);
    expect(decided[0]?.outcome).toEqual({ kind: 'agent', id: hideAgent.id });
  });

  it('name only rules the catalogue lists', () => {
    const site = delivery('site', hideGateway.id);
    const { legs } = plan(facts({ streams: [cameraStream('hide', [site])] }));
    const listed = new Set(catalogue(PLAN_RULES).map(entry => entry.id));
    for (const decision of legs.flatMap(leg => leg.decisions)) expect(listed.has(decision.rule)).toBe(true);
  });
});

describe('delivery.onward', () => {
  it('adds a delivery at conservation.tv for a publisher going live on site, once', () => {
    const live = { gatewayId: 'gateway-hide', onSite: true, fedAlready: false };
    expect(OnwardDeliveryRule(live)).toEqual({ gatewayId: 'conservationtv' });
    expect(OnwardDeliveryRule({ ...live, fedAlready: true })).toBeNull();
  });

  it('adds none off site, or at conservation.tv itself', () => {
    expect(OnwardDeliveryRule({ gatewayId: 'relay', onSite: false, fedAlready: false })).toBeNull();
    expect(OnwardDeliveryRule({ gatewayId: 'conservationtv', onSite: true, fedAlready: false })).toBeNull();
  });
});

describe('delivery.heard', () => {
  it('is off for a delivery that does not run, unknown for one that runs unwatched, reported otherwise', () => {
    expect(HeardRule({ runs: false, watchedBy: hideAgent.id }).says).toBe('off');
    expect(HeardRule({ runs: true, watchedBy: null })).toEqual({
      says: 'unknown',
      why: 'Nothing is set to report about it'
    });
    expect(HeardRule({ runs: true, watchedBy: hideAgent.id })).toEqual({ says: 'reported', why: null });
  });

  it('is read from the plan: who watches each delivery, and which cameras are probed', () => {
    const site = delivery('site', hideGateway.id);
    const pushed = delivery('pushed', relay.id);
    const topology = facts({ streams: [cameraStream('hide', [site]), publisherStream('backpack', [pushed])] });
    const planned = plan(topology);
    const status = plannedStatus(planned, agentPlans(planned, topology));
    expect(status.probedCameraIds).toEqual(['camera-hide']);
    expect(status.deliveries).toEqual([
      { id: 'site', runs: true, watchedBy: hideAgent.id },
      { id: 'pushed', runs: true, watchedBy: hideAgent.id }
    ]);
  });

  it('has nobody watching what a publisher pushes while the organisation has no active agent', () => {
    const topology = facts({ agents: [], streams: [publisherStream('backpack', [delivery('pushed', relay.id)])] });
    const planned = plan(topology);
    expect(plannedStatus(planned, []).deliveries).toEqual([{ id: 'pushed', runs: true, watchedBy: null }]);
  });

  it('does not count a delivery nobody is placed to carry, even on a network with an active agent', () => {
    // A camera's stream sent straight to conservation.tv with no agent pinned: nothing delivers it.
    const topology = facts({ agents: [], streams: [cameraStream('hide', [delivery('away', conservationtv.id)])] });
    const [away] = plannedStatus(plan(topology), []).deliveries;
    expect(away).toMatchObject({ runs: false });
  });
});

describe('delivery.refusal', () => {
  it('refuses nothing for reasons that may yet lift', () => {
    expect(RefusalRule({ reasons: [] })).toBeNull();
    expect(RefusalRule({ reasons: [stops('camera_off', 'camera'), stops('no_carrier')] })).toBeNull();
  });

  it('refuses a permanent reason as the write it stops is refused', () => {
    expect(RefusalRule({ reasons: [forbids('gateway_missing', 'gone')] })).toBe('invalid_reference');
    expect(RefusalRule({ reasons: [forbids('pinned_cannot_send', 'camera')] })).toBe('invalid_reference');
    expect(RefusalRule({ reasons: [forbids('feed_sends_nothing_on', 'feed')] })).toBe('unsupported_delivery');
    expect(RefusalRule({ reasons: [forbids('gateway_holds_another', 'relay')] })).toBe('in_use');
  });

  it('says what is not there before what has no place, before what is taken', () => {
    const taken = forbids('gateway_holds_another', 'relay');
    const unfit = forbids('gateway_takes_publishers_only', 'relay');
    expect(RefusalRule({ reasons: [taken, unfit] })).toBe('unsupported_delivery');
    expect(RefusalRule({ reasons: [taken, unfit, forbids('feed_missing', 'feed')] })).toBe('invalid_reference');
  });

  it('refuses what a proposal shows could never run, and passes what it shows may', () => {
    const publisher = { kind: 'publisher' } as const;
    const taken = facts({ streams: [publisherStream('backpack', [delivery('there', relay.id)])] });
    const refused = proposeStream(taken, { origin: publisher, gatewayIds: [relay.id], publisherDeviceId: null });
    expect(RefusalRule({ reasons: refused.legs[0]!.reasons })).toBe('in_use');
    const idle = proposeStream(facts({ agents: [] }), {
      origin: { kind: 'camera', deviceId: 'camera', networkId: 'hide', enabled: true },
      gatewayIds: [conservationtv.id],
      publisherDeviceId: null
    });
    expect(idle.legs[0]?.runs).toBe(false);
    expect(RefusalRule({ reasons: idle.legs[0]!.reasons })).toBeNull();
  });
});
