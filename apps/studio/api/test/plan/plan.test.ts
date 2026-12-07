import { describe, expect, it } from 'vitest';
import { carries, legInto, legsOf, plan, watches } from '../../src/plan/plan.ts';
import {
  cameraStream,
  conservationtv,
  delivery,
  facts,
  forbids,
  hideAgent,
  hideGateway,
  output,
  publisherStream,
  relay,
  stops
} from './fixtures.ts';

const legOf = (topology: ReturnType<typeof facts>, deliveryId: string) => legInto(plan(topology), deliveryId)!;

describe('a camera', () => {
  it('is pulled onto its site gateway by the agent that runs it, which also watches it', () => {
    const leg = legOf(facts({ streams: [cameraStream('falls', [delivery('site', hideGateway.id)])] }), 'site');
    expect(leg).toMatchObject({
      signal: { kind: 'stream', id: 'falls' },
      from: { kind: 'camera', id: 'camera-falls' },
      carrier: { kind: 'agent', id: hideAgent.id },
      hostAgentId: hideAgent.id,
      held: true,
      runs: true,
      reasons: [],
      observer: { means: 'hostAgent', agentId: hideAgent.id }
    });
  });

  it('is copied onward by the agent that has it, which watches the copy on the relay', () => {
    const topology = facts({
      streams: [
        cameraStream('falls', [
          delivery('site', hideGateway.id),
          delivery('copy', conservationtv.id, { feedDeliveryId: 'site' })
        ])
      ]
    });
    expect(legOf(topology, 'copy')).toMatchObject({
      from: { kind: 'delivery', id: 'site' },
      carrier: { kind: 'agent', id: hideAgent.id },
      hostAgentId: null,
      held: false,
      accepts: ['moq'],
      runs: true,
      observer: { means: 'stats', agentId: hideAgent.id }
    });
  });

  it('has its feed planned before the copy, whichever was made first', () => {
    const topology = facts({
      streams: [
        cameraStream('falls', [
          delivery('a-copy', conservationtv.id, { feedDeliveryId: 'b-site' }),
          delivery('b-site', hideGateway.id)
        ])
      ]
    });
    expect(plan(topology).legs.map(leg => leg.id)).toEqual(['b-site', 'a-copy']);
  });

  it('sent straight to the internet has nobody to carry it until an agent is pinned', () => {
    const unpinned = facts({ streams: [cameraStream('falls', [delivery('direct', conservationtv.id)])] });
    expect(legOf(unpinned, 'direct')).toMatchObject({
      carrier: null,
      runs: false,
      reasons: [stops('no_carrier', null)]
    });

    const pinned = facts({
      streams: [cameraStream('falls', [delivery('direct', conservationtv.id, { pinnedDeviceId: hideAgent.id })])]
    });
    expect(legOf(pinned, 'direct')).toMatchObject({
      carrier: { kind: 'agent', id: hideAgent.id },
      held: false,
      runs: true
    });
  });

  it('that is switched off stops its delivery, and every copy of it', () => {
    const topology = facts({
      streams: [
        cameraStream(
          'falls',
          [delivery('site', hideGateway.id), delivery('copy', conservationtv.id, { feedDeliveryId: 'site' })],
          false
        )
      ]
    });
    expect(legOf(topology, 'site').reasons).toEqual([stops('camera_off', 'camera-falls')]);
    expect(legOf(topology, 'copy').reasons).toEqual([stops('feed_not_running', 'site')]);
  });

  it('on a site with no active agent is carried and watched by nobody', () => {
    const topology = facts({
      agents: [{ ...hideAgent, active: false }],
      streams: [cameraStream('falls', [delivery('site', hideGateway.id)])]
    });
    expect(legOf(topology, 'site')).toMatchObject({
      carrier: null,
      hostAgentId: null,
      runs: false,
      reasons: [stops('no_carrier', null)],
      observer: { means: 'hostAgent', agentId: null }
    });
  });
});

describe('a publisher', () => {
  it('pushes straight to conservation.tv, watched there by the oldest active agent', () => {
    const leg = legOf(
      facts({ streams: [publisherStream('phone', [delivery('direct', conservationtv.id)])] }),
      'direct'
    );
    expect(leg).toMatchObject({
      from: { kind: 'publisher', id: null },
      carrier: { kind: 'external', id: null },
      held: false,
      runs: true,
      observer: { means: 'stats', agentId: hideAgent.id }
    });
  });

  it('pushes to a site gateway, which its agent holds and copies onward', () => {
    const topology = facts({
      streams: [
        publisherStream('encoder', [
          delivery('ingest', hideGateway.id),
          delivery('onward', conservationtv.id, { feedDeliveryId: 'ingest' })
        ])
      ]
    });
    expect(legOf(topology, 'ingest')).toMatchObject({
      carrier: { kind: 'external', id: null },
      hostAgentId: hideAgent.id,
      held: true,
      runs: true,
      observer: { means: 'hostAgent', agentId: hideAgent.id }
    });
    expect(legOf(topology, 'onward')).toMatchObject({
      carrier: { kind: 'agent', id: hideAgent.id },
      held: false,
      runs: true
    });
  });

  it('pushes to a hosted relay, whose stats page an agent polls', () => {
    const leg = legOf(facts({ streams: [publisherStream('backpack', [delivery('slot', relay.id)])] }), 'slot');
    expect(leg).toMatchObject({
      carrier: { kind: 'external', id: null },
      accepts: ['srt', 'srtla', 'rist', 'rtmp'],
      runs: true,
      observer: { means: 'statsPage', agentId: hideAgent.id }
    });
  });

  it('at a relay nothing can watch is watched by nobody', () => {
    const unwatched = { ...relay, record: { ...relay.record, observed: 'none' as const } };
    const topology = facts({
      gateways: [conservationtv, hideGateway, unwatched],
      streams: [publisherStream('backpack', [delivery('slot', relay.id)])]
    });
    expect(legOf(topology, 'slot').observer).toEqual({ means: 'none', agentId: null });
  });

  it('with no agent in the organisation is still carried, and watched by nobody', () => {
    const topology = facts({
      agents: [],
      streams: [publisherStream('phone', [delivery('direct', conservationtv.id)])]
    });
    expect(legOf(topology, 'direct')).toMatchObject({ runs: true, observer: { means: 'stats', agentId: null } });
  });

  it('pinned to a browser is that browser to carry', () => {
    const topology = facts({
      streams: [publisherStream('phone', [delivery('direct', conservationtv.id, { pinnedDeviceId: 'browser' })])]
    });
    expect(legOf(topology, 'direct').carrier).toEqual({ kind: 'device', id: 'browser' });
  });

  it('cannot be carried by an agent to a gateway it does not run', () => {
    const topology = facts({
      streams: [publisherStream('phone', [delivery('direct', conservationtv.id, { pinnedDeviceId: hideAgent.id })])]
    });
    expect(legOf(topology, 'direct')).toMatchObject({
      runs: false,
      reasons: [stops('publisher_needs_own_gateway', hideAgent.id)]
    });
  });
});

describe('what stops a leg', () => {
  it('a gateway that is not there', () => {
    const leg = legOf(facts({ streams: [publisherStream('phone', [delivery('lost', 'gone')])] }), 'lost');
    expect(leg.reasons).toEqual([forbids('gateway_missing', 'gone')]);
  });

  it('a gateway nothing is published to', () => {
    const deaf = { ...relay, id: 'deaf', record: { ...relay.record, accepts: [] } };
    const topology = facts({
      gateways: [conservationtv, hideGateway, deaf],
      streams: [publisherStream('phone', [delivery('to-deaf', 'deaf')])]
    });
    expect(legOf(topology, 'to-deaf').reasons).toEqual([forbids('gateway_accepts_nothing', 'deaf')]);
  });

  it('a feed that is not there', () => {
    const topology = facts({
      streams: [cameraStream('falls', [delivery('copy', conservationtv.id, { feedDeliveryId: 'missing' })])]
    });
    expect(legOf(topology, 'copy').reasons).toEqual([stops('no_carrier', null), forbids('feed_missing', 'missing')]);
  });

  it('a feed another agent has', () => {
    const other = { id: 'agent-other', name: 'Other agent', networkId: 'other', active: true };
    const otherGateway = { ...hideGateway, id: 'gateway-other', networkId: 'other' };
    const topology = facts({
      agents: [hideAgent, other],
      gateways: [conservationtv, hideGateway, otherGateway, relay],
      streams: [
        cameraStream('falls', [
          delivery('site', hideGateway.id),
          delivery('copy', conservationtv.id, { feedDeliveryId: 'site', pinnedDeviceId: other.id })
        ])
      ]
    });
    expect(legOf(topology, 'copy').reasons).toEqual([stops('feed_carried_elsewhere', 'site')]);
  });

  it('an agent pinned to carry that runs no gateway', () => {
    const idle = { id: 'agent-idle', name: 'Idle agent', networkId: 'empty', active: true };
    const topology = facts({
      agents: [hideAgent, idle],
      streams: [cameraStream('falls', [delivery('direct', conservationtv.id, { pinnedDeviceId: idle.id })])]
    });
    expect(legOf(topology, 'direct').reasons).toEqual([stops('carrier_runs_no_gateway', idle.id)]);
  });

  it('a camera’s stream at a gateway that takes publishers only', () => {
    const topology = facts({ streams: [cameraStream('falls', [delivery('to-relay', relay.id)])] });
    expect(legOf(topology, 'to-relay').reasons).toEqual([
      stops('no_carrier', null),
      forbids('gateway_takes_publishers_only', relay.id)
    ]);
  });

  it('a pinned device at a gateway that takes publishers only, where a copy has a place', () => {
    const topology = facts({
      streams: [
        publisherStream('phone', [
          delivery('site', hideGateway.id),
          delivery('copy', relay.id, { feedDeliveryId: 'site' })
        ]),
        publisherStream('tablet', [delivery('pinned', relay.id, { pinnedDeviceId: 'browser' })])
      ]
    });
    const refused = forbids('gateway_takes_publishers_only', relay.id);
    // A copy is sent on by the agent holding what it copies, as to any gateway.
    expect(legOf(topology, 'copy').runs).toBe(true);
    // The second there is also refused the place the first has.
    expect(legOf(topology, 'pinned').reasons).toEqual([forbids('gateway_holds_another', relay.id), refused]);
  });

  it('a copy of a delivery at a gateway nothing is sent on from', () => {
    const topology = facts({
      streams: [
        publisherStream('phone', [
          delivery('at-relay', relay.id),
          delivery('copy', conservationtv.id, { feedDeliveryId: 'at-relay' })
        ])
      ]
    });
    expect(legOf(topology, 'at-relay').runs).toBe(true);
    expect(legOf(topology, 'copy').reasons).toContainEqual(forbids('feed_sends_nothing_on', 'at-relay'));
  });

  it('a camera pinned to send', () => {
    const topology = facts({
      cameraIds: ['camera-other'],
      streams: [publisherStream('phone', [delivery('site', hideGateway.id, { pinnedDeviceId: 'camera-other' })])]
    });
    expect(legOf(topology, 'site').reasons).toContainEqual(forbids('pinned_cannot_send', 'camera-other'));
  });

  it('a preview at a gateway that takes publishers only', () => {
    const broadcast = output('broadcast', {
      agentId: hideAgent.id,
      previews: [{ id: 'preview', gatewayId: relay.id }]
    });
    const leg = legOf(facts({ outputs: [broadcast] }), 'preview');
    expect(leg.reasons).toEqual([forbids('gateway_takes_publishers_only', relay.id)]);
  });

  it('a chain that feeds itself, which ends rather than running', () => {
    const topology = facts({
      streams: [
        cameraStream('falls', [
          delivery('a', hideGateway.id, { feedDeliveryId: 'b' }),
          delivery('b', hideGateway.id, { feedDeliveryId: 'a' })
        ])
      ]
    });
    expect(plan(topology).legs.map(leg => leg.runs)).toEqual([false, false]);
  });
});

describe('a programme', () => {
  it("is carried to each preview's gateway and each channel that is on by its output's agent", () => {
    const topology = facts({
      outputs: [
        output('broadcast', {
          agentId: hideAgent.id,
          previews: [
            { id: 'preview-internet', gatewayId: conservationtv.id },
            { id: 'preview-site', gatewayId: hideGateway.id }
          ],
          forwards: [
            { id: 'forward-on', channelId: 'twitch', enabled: true },
            { id: 'forward-off', channelId: 'youtube', enabled: false }
          ]
        })
      ]
    });
    const legs = legsOf(plan(topology), { kind: 'programme', id: 'broadcast' });
    expect(legs.map(leg => leg.id)).toEqual(['preview-internet', 'preview-site', 'forward-on']);
    for (const leg of legs) {
      expect(leg).toMatchObject({
        from: { kind: 'programme', id: 'broadcast' },
        carrier: { kind: 'agent', id: hideAgent.id },
        runs: true,
        observer: { means: 'carrier', agentId: hideAgent.id }
      });
    }
    expect(legs[1]!.hostAgentId).toBe(hideAgent.id);
  });

  it('goes nowhere while its output has no agent', () => {
    const topology = facts({
      outputs: [output('broadcast', { previews: [{ id: 'preview', gatewayId: conservationtv.id }] })]
    });
    expect(legOf(topology, 'preview')).toMatchObject({
      carrier: null,
      runs: false,
      reasons: [stops('no_agent', 'broadcast')]
    });
  });
});

describe('who a leg admits', () => {
  const topology = facts({
    streams: [
      cameraStream('falls', [
        delivery('site', hideGateway.id),
        delivery('copy', conservationtv.id, { feedDeliveryId: 'site' })
      ]),
      publisherStream('phone', [delivery('direct', conservationtv.id, { pinnedDeviceId: 'browser' })])
    ]
  });

  it('lets the agent the plan chose publish what it sends, and nothing it holds', () => {
    expect(carries(legOf(topology, 'copy'), hideAgent.id, false)).toBe(true);
    expect(carries(legOf(topology, 'copy'), 'agent-other', false)).toBe(false);
    expect(carries(legOf(topology, 'site'), hideAgent.id, false)).toBe(false);
  });

  it('lets a pinned device publish, and nobody publish for someone outside', () => {
    expect(carries(legOf(topology, 'direct'), 'browser', true)).toBe(true);
    const pushed = facts({ streams: [publisherStream('phone', [delivery('direct', conservationtv.id)])] });
    expect(carries(legOf(pushed, 'direct'), hideAgent.id, false)).toBe(false);
  });

  it('has the observer watch a delivery on a relay, and not one on the gateway it runs', () => {
    expect(watches(legOf(topology, 'copy'), hideAgent.id)).toBe(true);
    expect(watches(legOf(topology, 'direct'), hideAgent.id)).toBe(true);
    expect(watches(legOf(topology, 'site'), hideAgent.id)).toBe(false);
  });
});

describe('the plan as a whole', () => {
  it('is the same for the same facts', () => {
    const topology = facts({
      streams: [
        cameraStream('falls', [
          delivery('site', hideGateway.id),
          delivery('copy', conservationtv.id, { feedDeliveryId: 'site' })
        ]),
        publisherStream('backpack', [delivery('slot', relay.id)])
      ],
      outputs: [output('broadcast', { agentId: hideAgent.id, previews: [{ id: 'preview', gatewayId: relay.id }] })]
    });
    expect(plan(structuredClone(topology))).toEqual(plan(topology));
    expect(JSON.stringify(plan(structuredClone(topology)))).toBe(JSON.stringify(plan(topology)));
  });

  it('runs the oldest of two gateways an agent could on one network', () => {
    const second = { ...hideGateway, id: 'gateway-hide-2' };
    const topology = facts({
      gateways: [conservationtv, hideGateway, second, relay],
      streams: [cameraStream('falls', [delivery('first', hideGateway.id), delivery('second', second.id)])]
    });
    expect(legOf(topology, 'first')).toMatchObject({ hostAgentId: hideAgent.id, runs: true });
    expect(legOf(topology, 'second')).toMatchObject({ hostAgentId: null, carrier: null, runs: false });
  });
});
