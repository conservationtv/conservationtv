import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createVm, deleteVm, extendVm, sh } from './boat.ts';
import { AGENT_IMAGE, LAB_DIR, NODE_NAMES, NODES, type NodeName, PUBLISHER_IMAGE } from './config.ts';
import { agentScript, baseScript, cameraScript, sinkScript, tailnetScript } from './remote.ts';
import { type LabState, readState, studioOf, type Vm, vmOf, writeState } from './state.ts';
import { setUpStudio } from './studio.ts';

// Making the lab, and taking it down. Every step is recorded in the state, so `up` after a failure carries on.

const TTL_SECONDS = 12 * 3600;

function log(message: string) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`);
}

/** A WireGuard key pair: X25519, each key's 32 raw bytes in base64. */
function wgKeys(): Pick<Vm, 'wgPrivate' | 'wgPublic'> {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const wgPrivate = Buffer.from(privateKey.export({ format: 'jwk' }).d!, 'base64url').toString('base64');
  const wgPublic = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64');
  return { wgPrivate, wgPublic };
}

async function step(state: LabState, name: string, run: () => Promise<void>) {
  if (state.done.includes(name)) return;
  log(name);
  await run();
  state.done.push(name);
  writeState(state);
}

export async function up(): Promise<LabState> {
  const state = readState();
  const save = () => writeState(state);

  // The VMs, in parallel.
  const created = await Promise.allSettled(
    NODE_NAMES.filter(name => !state.vms[name]).map(async name => {
      const spec = NODES[name];
      log(`create ${name} (${spec.type})`);
      const made = await createVm(`ha-lab-${name}`, spec.type, TTL_SECONDS);
      state.vms[name] = { name, id: made.id, ipv6: made.ipv6, lan: spec.lan, ...wgKeys() };
      save();
      log(`${name} ready: ${made.id} ${made.ipv6}`);
    })
  );
  const failed = created.filter(c => c.status === 'rejected');
  if (failed.length > 0)
    throw new AggregateError(
      failed.map(f => f.reason),
      'Some VMs were not made'
    );
  const vms = NODE_NAMES.map(name => vmOf(state, name));

  await step(state, 'base', async () => {
    await Promise.all(
      vms.map(vm => {
        const role = NODES[vm.name].role;
        const extra = role === 'camera' ? ['ffmpeg', 'fonts-dejavu-core'] : role === 'sink' ? ['ffmpeg'] : [];
        return sh(
          vm,
          baseScript(
            vm,
            vms.filter(p => p.name !== vm.name),
            extra
          ),
          { timeoutSeconds: 600 }
        );
      })
    );
  });

  await step(state, 'mesh check', async () => {
    const pings = vms
      .filter(vm => vm.name !== 'cam')
      .map(vm => `ping -c1 -W2 ${vm.lan} >/dev/null && echo ${vm.name} ok`)
      .join('; ');
    const ran = await sh(vmOf(state, 'cam'), pings, { timeoutSeconds: 60 });
    log(ran.stdout.trim().replaceAll('\n', ', '));
  });

  await step(state, 'cameras', async () => {
    const ran = await sh(vmOf(state, 'cam'), cameraScript(), { timeoutSeconds: 300 });
    log(ran.stdout.trim().replaceAll('\n', ', '));
  });

  await step(state, 'sink', async () => {
    const monitor = readFileSync(join(LAB_DIR, 'src/sinkmon.py'), 'utf8');
    await sh(vmOf(state, 'sink'), sinkScript(monitor), { timeoutSeconds: 300 });
  });

  await step(state, 'tailnet', async () => {
    await joinTailnet(state);
  });

  await step(state, 'studio', async () => {
    await setUpStudio(state, save);
  });

  await step(state, 'agents', async () => {
    await deployAgents(state);
  });

  return state;
}

/** The nodes that run an agent. */
function agentVms(state: LabState): Vm[] {
  return NODE_NAMES.map(name => vmOf(state, name)).filter(
    vm => NODES[vm.name].role === 'gateway' || NODES[vm.name].role === 'output'
  );
}

/** Joins the agents' VMs to the tailnet with the auth key in the file HALAB_TAILSCALE_KEY_FILE names. */
export async function joinTailnet(state: LabState): Promise<void> {
  const file = process.env.HALAB_TAILSCALE_KEY_FILE;
  if (!file) throw new Error('Set HALAB_TAILSCALE_KEY_FILE to a file holding a Tailscale auth key');
  const key = readFileSync(file, 'utf8').trim();
  await Promise.all(
    agentVms(state).map(async vm => {
      // A failure is reported without the script, which holds the key.
      const ran = await sh(vm, tailnetScript(vm.name, key), { timeoutSeconds: 300, allowFail: true });
      if (ran.code !== 0) throw new Error(`${vm.name} did not join the tailnet (exit ${ran.code})`);
      log(`${vm.name}: ${ran.stdout.trim().replaceAll('\n', ' ')}`);
    })
  );
}

/** Runs the agents again, with the binary built from this worktree as it is now. HALAB_AGENT_ENV adds to their environment (`A=1,B=2`). */
export async function deployAgents(state: LabState, only?: NodeName[]): Promise<void> {
  const studio = studioOf(state);
  const env = Object.fromEntries(
    (process.env.HALAB_AGENT_ENV ?? '')
      .split(',')
      .filter(Boolean)
      .map(pair => {
        // SAFETY: HALAB_AGENT_ENV is written as `A=1,B=2`, so each non-empty pair splits into a name and a value.
        return pair.split('=', 2) as [string, string];
      })
  );
  await Promise.all(
    agentVms(state)
      .filter(vm => !only || only.includes(vm.name))
      .map(async vm => {
        const agent = studio.agents[vm.name]!;
        const image = NODES[vm.name].role === 'output' ? PUBLISHER_IMAGE : AGENT_IMAGE;
        const ran = await sh(vm, agentScript({ image, name: vm.name, secretHex: agent.secretHex, env }), {
          timeoutSeconds: 900
        });
        log(`${vm.name}: ${ran.stdout.trim().replaceAll('\n', ' ')}`);
      })
  );
}

/** Pushes the sink monitor again, after changing it. */
export async function redeploySinkMonitor(state: LabState): Promise<void> {
  const monitor = readFileSync(join(LAB_DIR, 'src/sinkmon.py'), 'utf8');
  await sh(vmOf(state, 'sink'), sinkScript(monitor), { timeoutSeconds: 300 });
}

export async function extend(state: LabState, hours: number): Promise<void> {
  await Promise.all(Object.values(state.vms).map(vm => extendVm(vm!.id, hours * 3600)));
}

/** Deletes the VMs. The staging organisation stays, for its history; `--studio` is not offered on purpose. */
export async function down(state: LabState): Promise<void> {
  await Promise.all(
    Object.values(state.vms).map(async vm => {
      try {
        await deleteVm(vm!.id);
        log(`deleted ${vm!.name}`);
      } catch (error) {
        log(`delete ${vm!.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    })
  );
  state.vms = {};
  state.done = state.done.filter(d => d === 'studio');
  writeState(state);
}

export function vm(state: LabState, name: NodeName): Vm {
  return vmOf(state, name);
}
