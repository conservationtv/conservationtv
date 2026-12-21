import { sh } from './boat.ts';
import { NODE_NAMES, type NodeName } from './config.ts';
import { deployAgents, down, extend, joinTailnet, redeploySinkMonitor, up } from './lab.ts';
import { readState, vmOf } from './state.ts';
import { readSink, steady } from './observe.ts';

// pnpm lab <command>:
//   up                  make whatever of the lab is missing (VMs, mesh, cameras, sink, studio objects, agents)
//   status              the VMs, and whether the programme is steady at the sink
//   exec <node> <cmd>   run a command on a node
//   logs <node> [n]     the agent's last log lines on a node
//   sink [seconds]      the sink's last events
//   agents [node...]    run the agents again with the agent built from this worktree
//   tailnet             join the agents' VMs to the tailnet (HALAB_TAILSCALE_KEY_FILE)
//   sinkmon             push the sink monitor again
//   extend <hours>      keep the VMs that much longer
//   down                delete the VMs (the staging organisation stays)

/** The node an argument names, or an error listing the nodes there are. */
function nodeNamed(name: string | undefined): NodeName {
  const node = NODE_NAMES.find(n => n === name);
  if (!node) throw new Error(`No node ${name ?? '(none given)'}: one of ${NODE_NAMES.join(', ')}`);
  return node;
}

const [command, ...args] = process.argv.slice(2);
const state = readState();

switch (command) {
  case 'up': {
    await up();
    console.log('lab up');
    break;
  }
  case 'status': {
    for (const name of NODE_NAMES) {
      const vm = state.vms[name];
      console.log(`${name.padEnd(6)} ${vm ? `${vm.id} ${vm.lan} ${vm.ipv6}` : '-'}`);
    }
    if (state.vms.sink) console.log(JSON.stringify(await steady(state), null, 2));
    break;
  }
  case 'exec': {
    const ran = await sh(vmOf(state, nodeNamed(args[0])), args.slice(1).join(' '), {
      allowFail: true,
      timeoutSeconds: 300
    });
    process.stdout.write(ran.stdout);
    process.stderr.write(ran.stderr);
    process.exitCode = ran.code ?? 1;
    break;
  }
  case 'logs': {
    const ran = await sh(vmOf(state, nodeNamed(args[0])), `docker logs --tail ${args[1] ?? 80} ctv-agent 2>&1`, {
      allowFail: true
    });
    process.stdout.write(ran.stdout);
    break;
  }
  case 'sink': {
    const since = Date.now() - Number(args[0] ?? 20) * 1000;
    for (const event of await readSink(state, since)) console.log(JSON.stringify(event));
    break;
  }
  case 'agents': {
    await deployAgents(state, args.length > 0 ? args.map(arg => nodeNamed(arg)) : undefined);
    break;
  }
  case 'tailnet': {
    await joinTailnet(state);
    break;
  }
  case 'sinkmon': {
    await redeploySinkMonitor(state);
    break;
  }
  case 'extend': {
    await extend(state, Number(args[0] ?? 6));
    break;
  }
  case 'down': {
    await down(state);
    break;
  }
  default:
    console.error(
      'pnpm lab up | status | exec <node> <cmd> | logs <node> [n] | sink [s] | sinkmon | extend <h> | down'
    );
    process.exitCode = 1;
}
