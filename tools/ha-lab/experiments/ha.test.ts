import { beforeAll, describe, test } from 'vitest';

import type { NodeName } from '../src/config.ts';
import { PROCESS } from '../src/faults.ts';
import { arrangeStandbys } from '../src/site.ts';
import { setActiveAgent, setOutputDevice } from '../src/studio.ts';
import { expectAvailable, expectBackAfterRestore } from '../src/targets.ts';
import { type Lab, lab, runTrial, type TrialRecord, type TrialSpec, TRIALS } from '../src/trial.ts';

// On-prem HA: whatever one machine or process on the site does, the programme at the sink is out for no more than 30
// seconds, with nobody acting. Each fault lands on whichever machine holds the job at the time (failover is sticky, so
// the pairs trade places as the trials go).
//
//   HALAB_TRIALS=3 pnpm experiments            every fault, three times each
//   pnpm experiments -t 'gateway machine dies' one

async function trials(spec: TrialSpec): Promise<TrialRecord[]> {
  const records: TrialRecord[] = [];
  for (let i = 0; i < TRIALS; i++) records.push(await runTrial(spec));
  return records;
}

beforeAll(async () => {
  await arrangeStandbys(lab().studio);
});

describe('show publisher', () => {
  test('renderer crashes', async () => {
    expectAvailable(
      await trials({
        experiment: 'publisher/renderer-crash',
        node: r => r.publisher,
        fault: (l, r) => l.faults.killProcess(r.publisher, PROCESS.renderer)
      }),
      'renderer crash'
    );
  });

  test('renderer hangs', async () => {
    expectAvailable(
      await trials({
        experiment: 'publisher/renderer-hang',
        node: r => r.publisher,
        fault: (l, r) => l.faults.killProcess(r.publisher, PROCESS.renderer, 'STOP'),
        minWatchSeconds: 25
      }),
      'renderer hang'
    );
  });

  test("the programme's MediaMTX dies", async () => {
    expectAvailable(
      await trials({
        experiment: 'publisher/program-mediamtx-crash',
        node: r => r.publisher,
        fault: (l, r) => l.faults.killProcess(r.publisher, PROCESS.programMediamtx)
      }),
      'program MediaMTX crash'
    );
  });

  test('publisher agent crashes and is restarted', async () => {
    expectAvailable(
      await trials({
        experiment: 'publisher/agent-crash',
        node: r => r.publisher,
        fault: (l, r) => l.faults.agentCrash(r.publisher)
      }),
      'publisher agent crash'
    );
  });

  test('publisher machine dies', async () => {
    expectAvailable(
      await trials({
        experiment: 'publisher/death',
        node: r => r.publisherStandby,
        fault: (l, r) => l.faults.agentDeath(r.publisher)
      }),
      'publisher death'
    );
  });

  test('publisher machine loses power', async () => {
    expectAvailable(
      await trials({
        experiment: 'publisher/power-loss',
        node: r => r.publisherStandby,
        fault: (l, r) => l.faults.powerLoss(r.publisher)
      }),
      'publisher power loss'
    );
  });

  test("publisher's cable is pulled", async () => {
    expectAvailable(
      await trials({
        experiment: 'publisher/isolated',
        node: r => r.publisherStandby,
        fault: (l, r) => l.faults.isolate(r.publisher)
      }),
      'publisher isolated'
    );
  });

  test('planned move to the standby publisher', async () => {
    expectAvailable(
      await trials({
        experiment: 'publisher/planned-move',
        node: r => r.publisherStandby,
        fault: (l, r) => setOutputDevice(l.studio, r.publisherStandby)
      }),
      'planned publisher move'
    );
  });
});

describe('camera gateway', () => {
  test("the gateway's MediaMTX dies", async () => {
    expectAvailable(
      await trials({
        experiment: 'gateway/mediamtx-crash',
        node: r => r.gateway,
        fault: (l, r) => l.faults.killProcess(r.gateway, PROCESS.gatewayMediamtx)
      }),
      'gateway MediaMTX crash'
    );
  });

  test('gateway agent crashes and is restarted', async () => {
    expectAvailable(
      await trials({
        experiment: 'gateway/agent-crash',
        node: r => r.gateway,
        fault: (l, r) => l.faults.agentCrash(r.gateway)
      }),
      'gateway agent crash'
    );
  });

  test('gateway machine dies', async () => {
    expectAvailable(
      await trials({
        experiment: 'gateway/death',
        node: r => r.gatewayStandby,
        fault: (l, r) => l.faults.agentDeath(r.gateway)
      }),
      'gateway death'
    );
  });

  test('gateway machine loses power', async () => {
    expectAvailable(
      await trials({
        experiment: 'gateway/power-loss',
        node: r => r.gatewayStandby,
        fault: (l, r) => l.faults.powerLoss(r.gateway)
      }),
      'gateway power loss'
    );
  });

  test("gateway's cable is pulled", async () => {
    expectAvailable(
      await trials({
        experiment: 'gateway/isolated',
        node: r => r.gatewayStandby,
        fault: (l, r) => l.faults.isolate(r.gateway)
      }),
      'gateway isolated'
    );
  });

  test('planned switch to the standby gateway', async () => {
    expectAvailable(
      await trials({
        experiment: 'gateway/planned-switch',
        node: r => r.gatewayStandby,
        fault: (l, r) => setActiveAgent(l.studio, r.gatewayStandby)
      }),
      'planned gateway switch'
    );
  });
});

// What has no standby on this site: judged from its return.
describe('no standby', () => {
  const SITE: NodeName[] = ['cam', 'gw-a', 'gw-b', 'out-a', 'out-b'];
  const cut = (l: Lab) => Promise.all(SITE.map(n => l.faults.uplinkCut(n)));
  const mend = (l: Lab) => Promise.all(SITE.map(n => l.faults.reconnect(n)));

  test('a camera is gone for 20 s', async () => {
    expectBackAfterRestore(
      await trials({
        experiment: 'camera/outage-20s',
        node: r => r.gateway,
        fault: l => l.faults.cameraOff('cam3'),
        restore: { after: 20, act: l => l.faults.cameraOn('cam3') },
        watchSeconds: 110
      }),
      'camera gone 20 s'
    );
  });

  test("the site's uplink is down for 40 s", async () => {
    expectBackAfterRestore(
      await trials({
        experiment: 'site/uplink-down-40s',
        node: r => r.publisher,
        fault: cut,
        restore: { after: 40, act: mend },
        watchSeconds: 130
      }),
      'uplink down 40 s'
    );
  });
});
