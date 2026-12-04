import { describe, expect, it } from 'vitest';
import { planGateways, routes } from '../../src/plan/routes.ts';
import {
  cameraStream,
  conservationtv,
  delivery,
  facts,
  hideAgent,
  hideGateway,
  output,
  publisherStream,
  relay
} from './fixtures.ts';

const BROWSER = { kind: 'browser', id: null };
const BROADCAST = { kind: 'output', id: 'broadcast' };

describe('how a stream is read', () => {
  it('is by MoQ from conservation.tv in a browser, and from its own site by the output there', () => {
    const topology = facts({
      streams: [
        cameraStream('falls', [
          delivery('site', hideGateway.id),
          delivery('copy', conservationtv.id, { feedDeliveryId: 'site' })
        ])
      ],
      outputs: [output('broadcast', { agentId: hideAgent.id })]
    });
    expect(routes(topology)).toEqual([
      { streamId: 'falls', reader: BROWSER, deliveryId: 'copy', protocol: 'moq', reason: null },
      { streamId: 'falls', reader: BROADCAST, deliveryId: 'site', protocol: 'rtsps', reason: null }
    ]);
  });

  it('cannot be played in a browser from a relay read only by SRT, which an output plays', () => {
    const topology = facts({
      streams: [publisherStream('backpack', [delivery('slot', relay.id)])],
      outputs: [output('broadcast', { agentId: hideAgent.id })]
    });
    expect(routes(topology)).toEqual([
      { streamId: 'backpack', reader: BROWSER, deliveryId: null, protocol: null, reason: 'unplayable' },
      { streamId: 'backpack', reader: BROADCAST, deliveryId: 'slot', protocol: 'srt', reason: null }
    ]);
  });

  it('cannot be reached from the internet when it is delivered only on a site', () => {
    const topology = facts({ streams: [cameraStream('falls', [delivery('site', hideGateway.id)])] });
    expect(routes(topology)).toEqual([
      { streamId: 'falls', reader: BROWSER, deliveryId: null, protocol: null, reason: 'unreachable' }
    ]);
  });

  it('cannot be reached by an output that reads from one gateway the stream is not at', () => {
    const topology = facts({
      streams: [cameraStream('falls', [delivery('copy', conservationtv.id)])],
      outputs: [output('broadcast', { agentId: hideAgent.id, inputGatewayId: hideGateway.id })]
    });
    expect(routes(topology)[1]).toMatchObject({ reader: BROADCAST, deliveryId: null, reason: 'unreachable' });
  });

  it('is undelivered with no delivery, and an output with no agent reads nothing', () => {
    const topology = facts({ streams: [cameraStream('falls', [])], outputs: [output('broadcast')] });
    expect(routes(topology)).toEqual([
      { streamId: 'falls', reader: BROWSER, deliveryId: null, protocol: null, reason: 'undelivered' }
    ]);
  });
});

describe('a gateway as the plan reads it', () => {
  it('says what it takes, gives and holds, and who runs it now', () => {
    const [platform, site, hosted] = planGateways(facts());
    expect(platform).toMatchObject({ id: conservationtv.id, host: 'platform', hostAgentId: null, capacity: 'many' });
    expect(site).toMatchObject({ id: hideGateway.id, host: 'agent', hostAgentId: hideAgent.id, networkId: 'hide' });
    expect(hosted).toMatchObject({ id: relay.id, host: 'hosted', capacity: 'one', offers: ['srt'] });
  });
});
