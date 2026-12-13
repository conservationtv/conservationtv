import {
  cameraMetrics,
  channelMetrics,
  forwardMetrics,
  machineMetrics,
  pathMetrics,
  programMetrics,
  programSubject,
  relayMetrics,
  uplinkMetrics
} from '@conservationtv/reports';
import { describe, expect, it } from 'vitest';
import { evaluators } from '../../src/health/evaluators.ts';
import type { ExposureContext } from '../../src/health/exposure.ts';
import { about, findingOf, report, reportSamples, reporter } from './harness.ts';

const GB = 1024 ** 3;

/** A minute of an exposure delivering cleanly from its one path, and reaching the relay. */
function deliveringExposure(ready = 1) {
  return [
    report(pathMetrics.ready, ready),
    report(pathMetrics.ingestBitrate, 2_400_000),
    report(pathMetrics.ingestFrameErrors, 0),
    report(relayMetrics.ingestBitrate, 2_400_000)
  ];
}

/** As an agent from before an exposure was one path reports it: its path's series named by the `default` rendition. */
const RELEASED = { rendition: 'default' };

/** An exposure that nothing is published from: as the topology holds it. */
const served: ExposureContext = {
  published: false,
  upstreamExposureId: null,
  sourceOff: false,
  pushed: false
};

/** An exposure published to a relay from another the same agent serves. */
const relayed: ExposureContext = {
  published: false,
  upstreamExposureId: '0199e8b2-0000-7000-8000-00000000000c',
  sourceOff: false,
  pushed: false
};

describe('exposure', () => {
  it('is healthy while its path delivers', async () => {
    const agent = reporter(evaluators.exposure, { context: served });
    const opinion = await agent.minute(...deliveringExposure());
    expect(opinion.health).toBe('healthy');
  });

  it('judges the series an agent from before names by its rendition, by the worst of each check', async () => {
    const agent = reporter(evaluators.exposure, { context: served });
    const opinion = await agent.minute(...deliveringExposure(), report(pathMetrics.ready, 0.4, RELEASED));
    expect(opinion.health).toBe('unhealthy');
    expect(findingOf(opinion, pathMetrics.ready.name)).toMatchObject({
      health: 'unhealthy',
      summary: 'Ready 40% of the last 2 min',
      evidence: [{ dimensions: RELEASED, value: expect.closeTo(0.4) }]
    });
  });

  it('worsens at once, and recovers as soon as it has been well for the recovery window', async () => {
    const agent = reporter(evaluators.exposure, { context: served });
    await agent.minute(...deliveringExposure());
    // The window is two minutes, so the first minute down is half the window: degraded at once, then unhealthy.
    expect((await agent.minute(...deliveringExposure(0))).health).toBe('degraded');
    expect((await agent.minute(...deliveringExposure(0))).health).toBe('unhealthy');

    // A minute well is longer than the recovery window, whatever the two minutes before it hold.
    const recovered = await agent.minute(...deliveringExposure());
    expect(recovered.health).toBe('healthy');
    expect(recovered.state.pending).toBeNull();
    expect(findingOf(recovered, pathMetrics.ready.name)?.summary).toBe('Ready 100% of the last 45 sec');

    // Once taken as recovered, the outage it recovered from isn't judged again, though it is still within two minutes.
    expect((await agent.minute(...deliveringExposure())).health).toBe('healthy');
  });

  it("doesn't count what it can't judge, such as a relay it isn't published to", async () => {
    const agent = reporter(evaluators.exposure, { context: served });
    const opinion = await agent.minute(...deliveringExposure().slice(0, -1));
    expect(opinion.health).toBe('healthy');
    expect(findingOf(opinion, relayMetrics.ingestBitrate.name)).toBeUndefined();
  });

  it('judges its path only while it is read, and is idle when it is not', async () => {
    const agent = reporter(evaluators.exposure, { context: served });
    const read = [
      report(pathMetrics.ready, 1),
      report(pathMetrics.read, 1),
      report(pathMetrics.ingestBitrate, 2_400_000)
    ];
    const unread = [report(pathMetrics.ready, 0), report(pathMetrics.read, 0), report(pathMetrics.ingestBitrate, 0)];
    const active = await agent.minute(...read);
    expect(active).toMatchObject({ health: 'healthy', activity: 'active' });

    const idle = await agent.minutes(3, ...unread);
    expect(idle).toMatchObject({ health: 'unknown', activity: 'idle' });
    expect(findingOf(idle, 'demand')?.summary).toBe('Idle: nothing is reading it');
  });

  it('expects a path a publisher is planned to read, whether or not the publisher is there', async () => {
    const agent = reporter(evaluators.exposure, { context: { ...served, published: true } });
    const opinion = await agent.minute(
      report(pathMetrics.ready, 0),
      report(pathMetrics.read, 0),
      report(pathMetrics.ingestBitrate, 0)
    );
    expect(opinion).toMatchObject({ health: 'unhealthy', activity: 'active' });
  });

  it('expects it of an agent from before as well', async () => {
    const agent = reporter(evaluators.exposure, { context: { ...served, published: true } });
    const opinion = await agent.minute(
      report(pathMetrics.ready, 0, RELEASED),
      report(pathMetrics.read, 0, RELEASED),
      report(pathMetrics.ingestBitrate, 0, RELEASED)
    );
    expect(opinion).toMatchObject({ health: 'unhealthy', activity: 'active' });
  });

  it('is unhealthy when its publisher reads little of what the path receives', async () => {
    const agent = reporter(evaluators.exposure, { context: { ...served, published: true } });
    const opinion = await agent.minute(
      report(pathMetrics.ready, 1),
      report(pathMetrics.ingestBitrate, 2_000_000),
      report(pathMetrics.publisherEgressBitrate, 100_000)
    );
    expect(findingOf(opinion, pathMetrics.publisherEgressBitrate.name)).toMatchObject({
      health: 'unhealthy',
      summary: 'Its publisher read 5% of what the path received in the last 2 min'
    });
  });

  it('judges the relay by whether it has the exposure, whoever is watching', async () => {
    const agent = reporter(evaluators.exposure, { context: relayed });
    const unwatched = [report(relayMetrics.ingestBitrate, 884), report(relayMetrics.viewers, 1)];
    const there = await agent.minute(report(relayMetrics.announced, 1), ...unwatched);
    expect(there).toMatchObject({ health: 'healthy', activity: 'active' });

    const gone = await agent.minutes(2, report(relayMetrics.announced, 0), ...unwatched);
    expect(gone).toMatchObject({ health: 'unhealthy', activity: 'active' });
    expect(findingOf(gone, relayMetrics.announced.name)?.summary).toBe('On the relay 0% of the last 105 sec');
  });

  it('judges the relay as an agent from before reports it, by its rendition', async () => {
    const agent = reporter(evaluators.exposure, { context: relayed });
    const unwatched = [report(relayMetrics.ingestBitrate, 884), report(relayMetrics.viewers, 1)];
    const gone = await agent.minutes(2, report(relayMetrics.announced, 0, RELEASED), ...unwatched);
    expect(gone).toMatchObject({ health: 'unhealthy', activity: 'active' });
  });

  it("doesn't judge the relay by what it carries, from an agent that says nothing else of it", async () => {
    const agent = reporter(evaluators.exposure, { context: relayed });
    const opinion = await agent.minute(report(relayMetrics.ingestBitrate, 0), report(relayMetrics.viewers, 2));
    expect(opinion).toMatchObject({ health: 'unknown', activity: 'active' });
    expect(findingOf(opinion, relayMetrics.announced.name)?.summary).toBe(
      "Its agent doesn't say whether the relay has it"
    );
  });

  it('is idle while nobody publishes a pushed stream, though its path is planned to be read', async () => {
    const agent = reporter(evaluators.exposure, { context: { ...served, published: true, pushed: true } });
    const opinion = await agent.minute(report(pathMetrics.ready, 0), report(pathMetrics.ingestBitrate, 0));
    expect(opinion).toMatchObject({ health: 'unknown', activity: 'idle' });
  });

  it('judges a pushed stream while someone publishes it', async () => {
    const agent = reporter(evaluators.exposure, { context: { ...served, published: true, pushed: true } });
    const opinion = await agent.minute(
      report(pathMetrics.ready, 1),
      report(pathMetrics.ingestBitrate, 2_000_000),
      report(pathMetrics.publisherEgressBitrate, 2_000_000)
    );
    expect(opinion).toMatchObject({ health: 'healthy', activity: 'active' });
  });

  it("doesn't judge a pushed stream's relay while it is not there", async () => {
    const agent = reporter(evaluators.exposure, { context: { ...relayed, pushed: true } });
    const opinion = await agent.minutes(2, report(relayMetrics.announced, 0));
    expect(opinion).toMatchObject({ health: 'unknown', activity: 'idle' });
  });

  describe('its uplink, as its publisher reports it', () => {
    /** A minute of the relay having the exposure, sending it on to `egress` bits a second of viewers. */
    const onTheRelay = (egress: number) => [
      report(relayMetrics.announced, 1),
      report(relayMetrics.egressBitrate, egress),
      report(relayMetrics.viewers, 2)
    ];
    /** A minute of a publisher's reports: every one in, round trip 120 ms, no loss, and `headroom`. */
    const uplink = (headroom: number, reported = 1) => [
      report(uplinkMetrics.rtt, 120),
      report(uplinkMetrics.loss, 0),
      report(uplinkMetrics.headroom, headroom),
      report(uplinkMetrics.reported, reported)
    ];

    it('is healthy while the uplink carries the stream', async () => {
      const agent = reporter(evaluators.exposure, { context: relayed });
      const opinion = await agent.minute(...onTheRelay(2_400_000), ...uplink(3));
      expect(opinion).toMatchObject({ health: 'healthy', activity: 'active' });
      expect(findingOf(opinion, uplinkMetrics.headroom.name)?.summary).toBe(
        'Uplink headroom 3 (mean of the last 2 min)'
      );
    });

    it('is degraded, then unhealthy, as the headroom falls, and says why', async () => {
      const agent = reporter(evaluators.exposure, { context: relayed });
      const tight = await agent.minutes(2, ...onTheRelay(2_400_000), ...uplink(1.2));
      expect(tight.health).toBe('degraded');
      const starved = await agent.minutes(2, ...onTheRelay(2_400_000), ...uplink(0.8));
      expect(starved.health).toBe('unhealthy');
      expect(findingOf(starved, uplinkMetrics.headroom.name)?.summary).toBe(
        'The uplink cannot carry this stream (headroom 0.8)'
      );
    });

    it('judges its round trip and loss by the publisher thresholds', async () => {
      const agent = reporter(evaluators.exposure, { context: relayed });
      const slow = await agent.minutes(
        2,
        ...onTheRelay(2_400_000),
        report(uplinkMetrics.rtt, 400),
        report(uplinkMetrics.loss, 0.15),
        report(uplinkMetrics.reported, 1)
      );
      expect(findingOf(slow, uplinkMetrics.rtt.name)).toMatchObject({
        health: 'degraded',
        summary: 'The uplink is slow to answer (round trip 400 ms)'
      });
      expect(findingOf(slow, uplinkMetrics.loss.name)).toMatchObject({
        health: 'unhealthy',
        summary: 'The uplink is losing what it sends (loss 15%)'
      });
      // A browser's report has no headroom: unknown, not failing.
      expect(findingOf(slow, uplinkMetrics.headroom.name)?.health).toBe('unknown');
    });

    it('is unhealthy when the publisher goes silent while watched', async () => {
      const agent = reporter(evaluators.exposure, { context: relayed });
      const silent = await agent.minutes(2, ...onTheRelay(2_400_000), report(uplinkMetrics.reported, 0));
      expect(silent.health).toBe('unhealthy');
      expect(findingOf(silent, uplinkMetrics.reported.name)?.summary).toBe(
        "The publisher has stopped reporting, as when its uplink is below the stream's rate (reported 0% of the time)"
      );
      expect(findingOf(silent, uplinkMetrics.rtt.name)?.health).toBe('unknown');
    });

    it("isn't judged while nobody watches: the agent's own reads don't count", async () => {
      const agent = reporter(evaluators.exposure, { context: relayed });
      const opinion = await agent.minutes(2, ...onTheRelay(4_000), ...uplink(0.2, 0));
      expect(opinion).toMatchObject({ health: 'healthy', activity: 'active' });
      expect(findingOf(opinion, uplinkMetrics.headroom.name)).toBeUndefined();
    });

    it("isn't judged by a publisher that reports nothing of its uplink", async () => {
      const agent = reporter(evaluators.exposure, { context: relayed });
      const opinion = await agent.minute(...onTheRelay(2_400_000));
      expect(opinion.health).toBe('healthy');
      expect(findingOf(opinion, uplinkMetrics.reported.name)).toBeUndefined();
    });
  });

  it('is degraded while the relay skips more than 5% for slow viewers', async () => {
    const agent = reporter(evaluators.exposure, { context: relayed });
    const watched = report(relayMetrics.egressBitrate, 2_400_000);
    const keeping = await agent.minute(
      report(relayMetrics.announced, 1),
      watched,
      report(relayMetrics.staleShare, 0.01)
    );
    expect(keeping.health).toBe('healthy');
    const behind = await agent.minutes(
      2,
      report(relayMetrics.announced, 1),
      watched,
      report(relayMetrics.staleShare, 0.084)
    );
    expect(behind.health).toBe('degraded');
    // A share is written to a tenth of a percent, so a few percent over the threshold still reads as over it.
    expect(findingOf(behind, relayMetrics.staleShare.name)?.summary).toBe(
      'Viewers are falling behind (8.4% skipped for slow viewers in the last 2 min)'
    );
  });

  it("doesn't judge the relay's skipping while nobody watches: the agent's own reads skip frames too", async () => {
    const agent = reporter(evaluators.exposure, { context: relayed });
    const opinion = await agent.minutes(
      2,
      report(relayMetrics.announced, 1),
      report(relayMetrics.egressBitrate, 4_000),
      report(relayMetrics.staleShare, 0.5)
    );
    expect(opinion.health).toBe('healthy');
    expect(findingOf(opinion, relayMetrics.staleShare.name)).toBeUndefined();
  });

  it("doesn't judge the relay's skipping when it doesn't say", async () => {
    const agent = reporter(evaluators.exposure, { context: relayed });
    const opinion = await agent.minute(
      report(relayMetrics.announced, 1),
      report(relayMetrics.egressBitrate, 2_400_000)
    );
    expect(opinion.health).toBe('healthy');
    expect(findingOf(opinion, relayMetrics.staleShare.name)?.health).toBe('unknown');
  });

  it('is off while its camera is switched off', async () => {
    const agent = reporter(evaluators.exposure, { context: { ...served, sourceOff: true } });
    const opinion = await agent.minute(...deliveringExposure(0));
    expect(opinion).toMatchObject({ health: 'unknown', activity: 'off' });
  });
});

describe('program', () => {
  const encoding = { fps: 30, layers: {} };

  /** A minute of OBS publishing the programme at `fps`. */
  function publishing(fps: number) {
    return [
      report(programMetrics.ready, 1),
      report(programMetrics.fallback, 0),
      report(programMetrics.fps, fps),
      report(programMetrics.renderSkipped, 0),
      report(programMetrics.outputSkipped, 0),
      report(programMetrics.congestion, 0),
      report(programMetrics.reconnecting, 0)
    ];
  }

  it('is healthy at the frame rate the output encodes at', async () => {
    const output = reporter(evaluators.program, { context: encoding });
    expect((await output.minute(...publishing(30))).health).toBe('healthy');
  });

  it("is degraded below the output's frame rate", async () => {
    const output = reporter(evaluators.program, { context: encoding });
    const opinion = await output.minute(...publishing(20));
    expect(opinion.health).toBe('degraded');
    expect(findingOf(opinion, programMetrics.fps.name)?.health).toBe('degraded');
  });

  it('is unhealthy for any reconnection in the window, however brief', async () => {
    const output = reporter(evaluators.program, { context: encoding });
    const blip = reportSamples(programMetrics.reconnecting, { min: 0, max: 1, avg: 0.1, last: 0 });
    const opinion = await output.minute(...publishing(30).slice(0, -1), blip);
    expect(opinion.health).toBe('unhealthy');
  });

  it("is degraded on the offline segment, and doesn't judge OBS by stats it isn't sending", async () => {
    const output = reporter(evaluators.program, { context: encoding });
    const opinion = await output.minute(report(programMetrics.ready, 1), report(programMetrics.fallback, 1));
    expect(opinion.health).toBe('degraded');
    expect(findingOf(opinion, programMetrics.fallback.name)?.summary).toBe(
      'On the offline segment 100% of the last 2 min'
    );
    expect(output.reads).not.toContain(programMetrics.fps.name);
  });

  it('is unknown once its output is gone', async () => {
    const output = reporter(evaluators.program, { context: undefined });
    expect((await output.minute(...publishing(30))).health).toBe('unknown');
  });
});

const OUTPUT = '0199e8b2-0000-7000-8000-00000000000d';

describe('forward', () => {
  it('is unhealthy while switched on and not connected', async () => {
    const output = reporter(evaluators.forward, { context: { enabled: true, outputId: OUTPUT } });
    const opinion = await output.minute(report(forwardMetrics.connected, 0), report(forwardMetrics.egressBitrate, 0));
    expect(opinion.health).toBe('unhealthy');
  });

  it("isn't judged while switched off, whatever it reports", async () => {
    const output = reporter(evaluators.forward, { context: { enabled: false, outputId: OUTPUT } });
    const opinion = await output.minute(report(forwardMetrics.connected, 0), report(forwardMetrics.egressBitrate, 0));
    expect(opinion).toMatchObject({ health: 'unknown', activity: 'off' });
    expect(findingOf(opinion, 'enabled')?.summary).toBe('Switched off');
  });

  it('is unhealthy when it sends little of what the programme receives', async () => {
    const output = reporter(evaluators.forward, { context: { enabled: true, outputId: OUTPUT } });
    const opinion = await output.minute(
      report(forwardMetrics.connected, 1),
      report(forwardMetrics.egressBitrate, 300_000),
      about(programSubject(OUTPUT), report(programMetrics.ingestBitrate, 6_000_000))
    );
    expect(findingOf(opinion, forwardMetrics.egressBitrate.name)).toMatchObject({
      health: 'unhealthy',
      summary: 'The forward sent 5% of what the programme received in the last 2 min'
    });
  });
});

describe('channel', () => {
  it('gives the platform two minutes to notice a stream before going unhealthy', async () => {
    const output = reporter(evaluators.channel, { context: { forwarded: true } });
    await output.minutes(3, report(channelMetrics.live, 1));
    const offline = report(channelMetrics.live, 0);
    expect((await output.minute(offline)).health).toBe('healthy');
    expect((await output.minute(offline)).health).toBe('healthy');
    expect((await output.minute(offline)).health).toBe('unhealthy');
  });

  it("isn't judged offline when nothing forwards to it", async () => {
    const output = reporter(evaluators.channel, { context: { forwarded: false } });
    expect(await output.minute(report(channelMetrics.live, 0))).toMatchObject({ health: 'unknown', activity: 'off' });
  });
});

describe('device', () => {
  it('is unhealthy when its disk is nearly full, and says how full', async () => {
    const agent = reporter(evaluators.device, { context: { kind: 'agent', cameraState: null } });
    const opinion = await agent.minute(
      report(machineMetrics.cpuUtilisation, 40),
      report(machineMetrics.memoryTotal, 8 * GB),
      report(machineMetrics.memoryAvailable, 4 * GB),
      report(machineMetrics.diskTotal, 100 * GB),
      report(machineMetrics.diskFree, 2 * GB)
    );
    expect(opinion.health).toBe('unhealthy');
    expect(findingOf(opinion, machineMetrics.diskFree.name)?.summary).toBe('Disk 2% free');
    expect(findingOf(opinion, machineMetrics.memoryAvailable.name)?.health).toBe('healthy');
  });

  it('judges a camera by whether it answers the probe, unless it is switched off', async () => {
    const camera = reporter(evaluators.device, { context: { kind: 'camera', cameraState: 'enabled' } });
    expect((await camera.minute(report(cameraMetrics.reachable, 1))).health).toBe('healthy');
    const unreachable = await camera.minutes(2, report(cameraMetrics.reachable, 0));
    expect(unreachable.health).toBe('unhealthy');
    expect(findingOf(unreachable, cameraMetrics.reachable.name)?.summary).toBe('Reachable 0% of the last 105 sec');

    camera.context = { kind: 'camera', cameraState: 'disabled' };
    expect(await camera.minute(report(cameraMetrics.reachable, 0))).toMatchObject({
      health: 'unknown',
      activity: 'off'
    });
  });
});
