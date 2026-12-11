import { describe, expect, it } from 'vitest';
import type { Origin } from '../../src/plan/facts.ts';
import { proposeCameraDeliveries, proposeDeliveries, proposeDelivery, proposeStream } from '../../src/plan/propose.ts';
import { plan } from '../../src/plan/plan.ts';
import {
  cameraStream,
  conservationtv,
  delivery,
  facts,
  forbids,
  hideAgent,
  hideGateway,
  publisherStream,
  relay
} from './fixtures.ts';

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
    expect(legs[0]?.reasons).toEqual([forbids('gateway_holds_another', relay.id)]);
    // The one already there keeps its place.
    expect(plan(taken).legs[0]).toMatchObject({ id: 'there', runs: true, reasons: [] });
  });

  it('refuses a delivery on an older stream at a gateway a newer stream already holds', () => {
    const taken = facts({
      streams: [publisherStream('a-older', []), publisherStream('b-newer', [delivery('held', relay.id)])]
    });
    const ask = {
      streamId: 'a-older',
      deliveryId: null,
      gatewayId: relay.id,
      feedDeliveryId: null,
      pinnedDeviceId: null
    };
    const proposal = proposeDelivery(taken, ask);
    expect(proposal?.refusal).toBe('in_use');
    expect(proposal?.leg?.reasons).toEqual([forbids('gateway_holds_another', relay.id)]);
  });
});

describe('proposeDelivery', () => {
  const falls = cameraStream('falls', [delivery('site', hideGateway.id)]);
  const ask = { streamId: 'falls', deliveryId: null, feedDeliveryId: null, pinnedDeviceId: null };

  it('plans a delivery to be made beside the stream’s others, and refuses nothing that runs', () => {
    const proposal = proposeDelivery(facts({ streams: [falls] }), {
      ...ask,
      gatewayId: conservationtv.id,
      feedDeliveryId: 'site'
    });
    expect(proposal?.leg).toMatchObject({ id: 'proposed', runs: true, carrier: { kind: 'agent', id: hideAgent.id } });
    expect(proposal?.refusal).toBeNull();
  });

  it('refuses one its gateway has no place for, as the write would', () => {
    const proposal = proposeDelivery(facts({ streams: [falls] }), { ...ask, gatewayId: relay.id });
    expect(proposal?.leg.reasons).toContainEqual(forbids('gateway_takes_publishers_only', relay.id));
    expect(proposal?.refusal).toBe('unsupported_delivery');
  });

  it('shows why one would not run yet without refusing it', () => {
    const off = cameraStream('falls', [delivery('site', hideGateway.id)], false);
    const proposal = proposeDelivery(facts({ streams: [off] }), {
      ...ask,
      gatewayId: conservationtv.id,
      feedDeliveryId: 'site'
    });
    expect(proposal?.leg.runs).toBe(false);
    expect(proposal?.refusal).toBeNull();
  });

  it('plans a change to a delivery that is there, where it stands', () => {
    const phone = publisherStream('phone', [delivery('site', hideGateway.id), delivery('at-relay', relay.id)]);
    const change = { streamId: 'phone', deliveryId: 'at-relay', gatewayId: relay.id, pinnedDeviceId: null };
    const kept = proposeDelivery(facts({ streams: [phone] }), { ...change, feedDeliveryId: null });
    expect(kept?.refusal).toBeNull();
    const fed = proposeDelivery(facts({ streams: [phone] }), { ...change, feedDeliveryId: 'site' });
    expect(fed?.leg.id).toBe('at-relay');
    expect(fed?.refusal).toBeNull();
  });

  it('refuses a change that pins a device to a delivery at a gateway that takes publishers only', () => {
    const phone = publisherStream('phone', [delivery('site', hideGateway.id), delivery('at-relay', relay.id)]);
    const change = { streamId: 'phone', deliveryId: 'at-relay', gatewayId: relay.id, feedDeliveryId: null };
    const pinned = proposeDelivery(facts({ streams: [phone] }), { ...change, pinnedDeviceId: 'browser' });
    expect(pinned?.leg.id).toBe('at-relay');
    expect(pinned?.refusal).toBe('unsupported_delivery');
  });

  it('answers nothing for a stream or a delivery that is not there', () => {
    expect(proposeDelivery(facts(), { ...ask, gatewayId: relay.id })).toBeUndefined();
    const gone = { ...ask, deliveryId: 'gone', gatewayId: relay.id };
    expect(proposeDelivery(facts({ streams: [falls] }), gone)).toBeUndefined();
  });
});

describe('proposeCameraDeliveries', () => {
  it('delivers a new camera’s stream on site on its network, and from there to conservation.tv', () => {
    expect(proposeCameraDeliveries(facts(), camera)).toEqual([
      { gatewayId: hideGateway.id, feedGatewayId: null, pinnedDeviceId: null },
      { gatewayId: conservationtv.id, feedGatewayId: hideGateway.id, pinnedDeviceId: null }
    ]);
  });

  it('delivers to conservation.tv alone for a camera on no network, or on one with no gateway on site', () => {
    const nowhere: Origin = { kind: 'camera', deviceId: 'camera', networkId: null, enabled: true };
    expect(proposeCameraDeliveries(facts(), nowhere).map(delivery => delivery.gatewayId)).toEqual([conservationtv.id]);
    const elsewhere: Origin = { kind: 'camera', deviceId: 'camera', networkId: 'other', enabled: true };
    expect(proposeCameraDeliveries(facts(), elsewhere).map(delivery => delivery.gatewayId)).toEqual([
      conservationtv.id
    ]);
  });

  it('never chooses a hosted relay, which takes publishers only', () => {
    const gatewayIds = proposeCameraDeliveries(facts(), camera).map(delivery => delivery.gatewayId);
    expect(gatewayIds).not.toContain(relay.id);
  });
});
