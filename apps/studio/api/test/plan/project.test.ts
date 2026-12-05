import { describe, expect, it } from 'vitest';
import { plan } from '../../src/plan/plan.ts';
import { credentialsRevision, projectGateway, projectRelays } from '../../src/plan/project.ts';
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

const NO_KEYS = new Map<string, string>();
const PAGE = { format: 'srt-live-server' as const, url: 'https://relay.example/stats' };

/** What the Hide agent is told of the gateway it runs, and what it watches on relays. */
function told(topology: ReturnType<typeof facts>, keyDigests = NO_KEYS) {
  const planned = plan(topology);
  const gateway = projectGateway(planned, topology, hideAgent.id, keyDigests);
  const published = new Set((gateway?.publishers ?? []).map(publisher => publisher.exposureId));
  const relays = projectRelays(planned, topology, hideAgent.id, published, new Map([[relay.id, PAGE]]));
  return { gateway, relays };
}

describe("an agent's gateway", () => {
  it('is nothing for an agent that runs none', () => {
    const topology = facts({ gateways: [conservationtv, relay] });
    expect(told(topology).gateway).toBeUndefined();
  });

  it('pulls a camera onto a path, probes it, and publishes its copy from that path', () => {
    const topology = facts({
      streams: [
        cameraStream('falls', [
          delivery('site', hideGateway.id),
          delivery('copy', conservationtv.id, { feedDeliveryId: 'site' })
        ])
      ]
    });
    expect(told(topology).gateway).toMatchObject({
      gatewayId: hideGateway.id,
      paths: [{ name: 'site/live', exposureId: 'site', source: { cameraId: 'camera-falls' } }],
      publishers: [
        {
          exposureId: 'copy',
          gatewayId: conservationtv.id,
          connect: { id: 'organisation', streamId: 'falls', exposureId: 'copy', action: 'publish' },
          path: 'site/live',
          credentials: 'none',
          ingest: ['moq']
        }
      ],
      stats: [{ id: 'organisation', gatewayId: conservationtv.id }],
      probes: [{ subjectId: 'device:camera-falls', cameraId: 'camera-falls' }],
      previews: []
    });
  });

  it('pulls a camera onto a path of its own to send it straight to the internet', () => {
    const topology = facts({
      streams: [cameraStream('falls', [delivery('direct', conservationtv.id, { pinnedDeviceId: hideAgent.id })])]
    });
    const { paths, publishers } = told(topology).gateway!;
    expect(paths).toEqual([{ name: 'direct/live', exposureId: 'direct', source: { cameraId: 'camera-falls' } }]);
    expect(publishers.map(({ exposureId, path }) => ({ exposureId, path }))).toEqual([
      { exposureId: 'direct', path: 'direct/live' }
    ]);
  });

  it('serves a copy at its own gateway from the path it copies', () => {
    const topology = facts({
      streams: [
        cameraStream('falls', [
          delivery('site', hideGateway.id),
          delivery('second', hideGateway.id, { feedDeliveryId: 'site' })
        ])
      ]
    });
    expect(told(topology).gateway!.paths[1]).toEqual({
      name: 'second/live',
      exposureId: 'second',
      source: { path: 'site/live' }
    });
  });

  it("holds a path a publisher pushes to, by the digest of the stream's key, and copies it onward", () => {
    const topology = facts({
      streams: [
        publisherStream('encoder', [
          delivery('ingest', hideGateway.id),
          delivery('onward', conservationtv.id, { feedDeliveryId: 'ingest' })
        ])
      ]
    });
    const digest = 'ab'.repeat(32);
    const { paths, publishers, probes } = told(topology, new Map([['encoder', digest]])).gateway!;
    expect(paths).toEqual([{ name: 'ingest/live', exposureId: 'ingest', source: { push: { keySha256: digest } } }]);
    expect(publishers).toHaveLength(1);
    expect(publishers[0]).toMatchObject({
      exposureId: 'onward',
      path: 'ingest/live',
      credentials: credentialsRevision(digest)
    });
    expect(probes).toEqual([]);
  });

  it('says nothing of a leg that does not run, or that another device carries', () => {
    const topology = facts({
      streams: [
        cameraStream('off', [delivery('off-site', hideGateway.id)], false),
        publisherStream('phone', [delivery('browser', hideGateway.id, { pinnedDeviceId: 'browser' })])
      ]
    });
    expect(told(topology).gateway).toMatchObject({ paths: [], publishers: [], probes: [] });
  });

  it("has a path for each output's preview delivered to it", () => {
    const topology = facts({
      outputs: [
        output('broadcast', {
          previews: [
            { id: 'preview-site', gatewayId: hideGateway.id },
            { id: 'preview-internet', gatewayId: conservationtv.id }
          ]
        })
      ]
    });
    expect(told(topology).gateway!.previews).toEqual([{ name: 'preview-site/live', previewId: 'preview-site' }]);
  });
});

describe('what an agent watches on relays', () => {
  it('is nothing for an agent that observes nothing there', () => {
    const topology = facts({ streams: [cameraStream('falls', [delivery('site', hideGateway.id)])] });
    expect(told(topology).relays).toBeUndefined();
  });

  it('follows the stats of what it publishes, and watches what it observes but does not publish', () => {
    const topology = facts({
      streams: [
        cameraStream('falls', [
          delivery('site', hideGateway.id),
          delivery('copy', conservationtv.id, { feedDeliveryId: 'site' })
        ]),
        publisherStream('phone', [delivery('direct', conservationtv.id)])
      ]
    });
    expect(told(topology).relays).toEqual({
      stats: [{ id: 'organisation', gatewayId: conservationtv.id }],
      watched: [
        {
          exposureId: 'direct',
          connect: { id: 'organisation', streamId: 'phone', exposureId: 'direct', action: 'read', protocol: 'moq' }
        }
      ]
    });
  });

  it("polls a hosted relay's stats page", () => {
    const topology = facts({ streams: [publisherStream('backpack', [delivery('slot', relay.id)])] });
    expect(told(topology).relays).toEqual({ stats: [], watched: [], pages: [{ exposureId: 'slot', ...PAGE }] });
  });
});
