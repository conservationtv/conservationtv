import { catalogue, recording, rule, RuleError } from '@conservationtv/rules';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { plan } from '../../src/plan/plan.ts';
import { CopyCarrierRule, HeldRule, OnwardDeliveryRule, PLAN_RULES } from '../../src/plan/rules.ts';
import { cameraStream, conservationtv, delivery, facts, hideAgent, hideGateway } from './fixtures.ts';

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
