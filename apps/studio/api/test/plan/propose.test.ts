import { describe, expect, it } from 'vitest';
import type { Origin } from '../../src/plan/facts.ts';
import { proposeDeliveries, proposeStream } from '../../src/plan/propose.ts';
import { plan } from '../../src/plan/plan.ts';
import { conservationtv, delivery, facts, hideAgent, hideGateway, publisherStream, relay } from './fixtures.ts';

const camera: Origin = { kind: 'camera', deviceId: 'camera', networkId: 'hide', enabled: true };
const publisher: Origin = { kind: 'publisher' };

describe('proposeDeliveries', () => {
  it('feeds what is elsewhere from the first delivery on site, and pins nothing', () => {
    const ask = { origin: camera, gatewayIds: [conservationtv.id, hideGateway.id], publisherDeviceId: null };
    expect(proposeDeliveries(facts(), ask)).toEqual([
      { gatewayId: hideGateway.id, feedGatewayId: null, pinnedDeviceId: null },
      { gatewayId: conservationtv.id, feedGatewayId: hideGateway.id, pinnedDeviceId: null }
    ]);
  });

  it("pins a camera's delivery elsewhere to its network's active agent when nothing on site feeds it", () => {
    const ask = { origin: camera, gatewayIds: [conservationtv.id], publisherDeviceId: null };
    expect(proposeDeliveries(facts(), ask)).toEqual([
      { gatewayId: conservationtv.id, feedGatewayId: null, pinnedDeviceId: hideAgent.id }
    ]);
  });

  it('pins nothing for a camera on a network with no active agent', () => {
    const ask = { origin: camera, gatewayIds: [conservationtv.id], publisherDeviceId: null };
    const idle = facts({ agents: [{ ...hideAgent, active: false }] });
    expect(proposeDeliveries(idle, ask)).toEqual([
      { gatewayId: conservationtv.id, feedGatewayId: null, pinnedDeviceId: null }
    ]);
  });

  it("pins a publisher's device to what its origin feeds, but never at a gateway that holds one signal", () => {
    const ask = { origin: publisher, gatewayIds: [relay.id, conservationtv.id], publisherDeviceId: 'browser' };
    expect(proposeDeliveries(facts(), ask)).toEqual([
      { gatewayId: relay.id, feedGatewayId: null, pinnedDeviceId: null },
      { gatewayId: conservationtv.id, feedGatewayId: null, pinnedDeviceId: 'browser' }
    ]);
  });

  it('leaves out a gateway that is not there, and one chosen twice', () => {
    const ask = {
      origin: publisher,
      gatewayIds: ['gone', conservationtv.id, conservationtv.id],
      publisherDeviceId: null
    };
    expect(proposeDeliveries(facts(), ask)).toEqual([
      { gatewayId: conservationtv.id, feedGatewayId: null, pinnedDeviceId: null }
    ]);
  });
});

describe('proposeStream', () => {
  it('plans what it proposes, each leg named by its gateway', () => {
    const ask = { origin: camera, gatewayIds: [hideGateway.id, conservationtv.id], publisherDeviceId: null };
    const { legs } = proposeStream(facts(), ask);
    expect(legs.map(leg => [leg.id, leg.runs, leg.carrier])).toEqual([
      [hideGateway.id, true, { kind: 'agent', id: hideAgent.id }],
      [conservationtv.id, true, { kind: 'agent', id: hideAgent.id }]
    ]);
  });

  it('says why a proposed delivery could not run', () => {
    const ask = { origin: camera, gatewayIds: [conservationtv.id], publisherDeviceId: null };
    const { legs } = proposeStream(facts({ agents: [] }), ask);
    expect(legs[0]?.runs).toBe(false);
    expect(legs[0]?.reasons.map(reason => reason.code)).toEqual(['no_carrier']);
  });

  it('is the plan the stream gets once it is made', () => {
    const ask = { origin: publisher, gatewayIds: [relay.id], publisherDeviceId: null };
    const { legs } = proposeStream(facts(), ask);
    expect(legs).toHaveLength(1);
    expect(legs[0]).toMatchObject({ id: relay.id, runs: true, carrier: { kind: 'external', id: null } });
  });

  it('refuses a gateway that holds one stream at a time and already has another', () => {
    const taken = facts({ streams: [publisherStream('backpack', [delivery('there', relay.id)])] });
    const ask = { origin: publisher, gatewayIds: [relay.id], publisherDeviceId: null };
    const { legs } = proposeStream(taken, ask);
    expect(legs[0]?.runs).toBe(false);
    expect(legs[0]?.reasons).toEqual([{ code: 'gateway_holds_another', about: relay.id }]);
    // The one already there keeps its place.
    expect(plan(taken).legs[0]).toMatchObject({ id: 'there', runs: true, reasons: [] });
  });
});
