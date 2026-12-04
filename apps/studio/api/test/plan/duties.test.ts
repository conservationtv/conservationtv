import { ServeDutiesRule, type CarriedDuty } from '@conservationtv/duties';
import { describe, expect, it } from 'vitest';
import { agentPlan } from '../../src/plan/duties.ts';
import { plan } from '../../src/plan/plan.ts';
import { cameraStream, conservationtv, delivery, facts, hideAgent, hideGateway, publisherStream } from './fixtures.ts';

const dutiesOf = (topology: ReturnType<typeof facts>) =>
  agentPlan(plan(topology), topology, hideAgent.id).duties.map(({ decisions: _decisions, ...duty }) => duty);

describe('agentPlan', () => {
  it('holds a camera at its own gateway, and sends a copy on from what it holds', () => {
    const site = delivery('site', hideGateway.id);
    const onward = delivery('onward', conservationtv.id, { feedDeliveryId: 'site' });
    const topology = facts({ streams: [cameraStream('hide', [site, onward])] });
    expect(dutiesOf(topology)).toEqual([
      {
        deliveryId: 'site',
        streamId: 'hide',
        does: 'hold',
        source: { kind: 'camera', id: 'camera-hide' },
        gatewayId: hideGateway.id,
        accepts: []
      },
      {
        deliveryId: 'onward',
        streamId: 'hide',
        does: 'send',
        source: { kind: 'delivery', id: 'site' },
        gatewayId: conservationtv.id,
        accepts: conservationtv.record.accepts
      }
    ]);
  });

  it('sends a camera straight on when it is pinned to a delivery elsewhere', () => {
    const direct = delivery('direct', conservationtv.id, { pinnedDeviceId: hideAgent.id });
    const [duty] = dutiesOf(facts({ streams: [cameraStream('hide', [direct])] }));
    expect(duty).toMatchObject({ does: 'send', source: { kind: 'camera', id: 'camera-hide' } });
  });

  it('holds what a publisher pushes to its gateway, and has no duty by what a publisher sends elsewhere', () => {
    const pushed = delivery('pushed', hideGateway.id);
    const away = delivery('away', conservationtv.id);
    const duties = dutiesOf(facts({ streams: [publisherStream('live', [pushed, away])] }));
    expect(duties).toHaveLength(1);
    expect(duties[0]).toMatchObject({ deliveryId: 'pushed', does: 'hold', source: { kind: 'publisher', id: null } });
  });

  it('has no duty by a delivery that does not run, and probes only cameras it has a duty by', () => {
    const site = delivery('site', hideGateway.id);
    const off = facts({ streams: [cameraStream('hide', [site], false)] });
    const planned = agentPlan(plan(off), off, hideAgent.id);
    expect(planned.duties).toEqual([]);
    expect(planned.probes).toEqual([]);
    const on = facts({ streams: [cameraStream('hide', [site])] });
    expect(agentPlan(plan(on), on, hideAgent.id).probes).toEqual(['camera-hide']);
  });

  it('says which gateway it runs and what it reports on, and records the rule behind each duty', () => {
    const site = delivery('site', hideGateway.id);
    const topology = facts({ streams: [cameraStream('hide', [site])] });
    const planned = agentPlan(plan(topology), topology, hideAgent.id);
    expect(planned.gatewayId).toBe(hideGateway.id);
    expect(planned.watches).toEqual([{ deliveryId: 'site', gatewayId: hideGateway.id, means: 'hostAgent' }]);
    expect(planned.duties[0]?.decisions.map(decision => decision.rule)).toEqual(['agent.duty']);
  });
});

describe('agent.serve', () => {
  const duty = (deliveryId: string, does: CarriedDuty['does'], source: CarriedDuty['source']): CarriedDuty => ({
    deliveryId,
    streamId: 'hide',
    does,
    source,
    gatewayId: does === 'hold' ? hideGateway.id : conservationtv.id
  });

  it('gives a held delivery a place, filled from its camera, its publisher, or the place it copies', () => {
    const { places, sendings } = ServeDutiesRule({
      duties: [
        duty('site', 'hold', { kind: 'camera', id: 'camera-hide' }),
        duty('pushed', 'hold', { kind: 'publisher', id: null }),
        duty('second', 'hold', { kind: 'delivery', id: 'site' })
      ]
    });
    expect(sendings).toEqual([]);
    expect(places.map(place => [place.name, place.source])).toEqual([
      ['site/live', { kind: 'camera', cameraId: 'camera-hide' }],
      ['pushed/live', { kind: 'push' }],
      ['second/live', { kind: 'place', name: 'site/live' }]
    ]);
  });

  it('sends a copy from the place it copies, at the cost of no place', () => {
    const served = ServeDutiesRule({ duties: [duty('onward', 'send', { kind: 'delivery', id: 'site' })] });
    expect(served.places).toEqual([]);
    expect(served.sendings).toEqual([
      { deliveryId: 'onward', streamId: 'hide', gatewayId: conservationtv.id, reads: 'site/live' }
    ]);
  });

  it('makes a place of its own for what it sends straight from a camera', () => {
    const served = ServeDutiesRule({ duties: [duty('direct', 'send', { kind: 'camera', id: 'camera-hide' })] });
    expect(served.places).toMatchObject([{ name: 'direct/live', source: { kind: 'camera', cameraId: 'camera-hide' } }]);
    expect(served.sendings).toMatchObject([{ deliveryId: 'direct', reads: 'direct/live' }]);
  });
});
