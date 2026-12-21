import { sh } from './boat.ts';
import type { NodeName } from './config.ts';
import { firewallScript } from './remote.ts';
import { type LabState, vmOf } from './state.ts';

// The faults a site suffers, each as something done to a node. Patterns in pkill are bracketed ([v]ignette) so they
// never match the shell running them.

export function faults(state: LabState) {
  const on = (node: NodeName, script: string, allowFail = false) =>
    sh(vmOf(state, node), script, { timeoutSeconds: 120, allowFail });

  return {
    /** The agent process dies; Docker starts it again, as a supervisor on site would. */
    agentCrash: (node: NodeName) =>
      on(node, `sudo kill -9 "$(pgrep -P "$(docker inspect -f '{{.State.Pid}}' ctv-agent)" | head -1)"`),
    /** The agent is gone and stays gone (no supervisor brings it back): a dead machine, as far as the agent goes. */
    agentDeath: (node: NodeName) => on(node, 'docker kill ctv-agent >/dev/null'),
    /** The agent is stopped cleanly (SIGTERM, its shutdown delay honoured), and stays stopped. */
    agentStop: (node: NodeName) => on(node, 'docker stop -t 30 ctv-agent >/dev/null'),
    agentStart: (node: NodeName) => on(node, 'docker start ctv-agent >/dev/null'),
    /** The machine loses power and boots again: an immediate reboot, no clean shutdown, nothing synced to disk. */
    powerLoss: (node: NodeName) =>
      on(
        node,
        `sudo systemd-run --quiet --on-active=1 --timer-property=AccuracySec=100ms /bin/sh -c 'echo 1 > /proc/sys/kernel/sysrq; echo b > /proc/sysrq-trigger'`
      ),
    /** The machine's network cable is pulled: no LAN, no internet. */
    isolate: (node: NodeName) => on(node, firewallScript('isolate')),
    /** The site's internet uplink fails: the LAN still works, nothing beyond it does (the sink included). */
    uplinkCut: (node: NodeName) => on(node, firewallScript('uplink')),
    reconnect: (node: NodeName) => on(node, firewallScript('clear')),
    /** One of the agent's own processes dies; the agent should start it again. */
    killProcess: (node: NodeName, pattern: string, signal = 'KILL') =>
      on(node, `sudo pkill -${signal} -f '${pattern}'`),
    cameraOff: (camera: string) => on('cam', `sudo systemctl stop halab-camera@${camera}`),
    cameraOn: (camera: string) => on('cam', `sudo systemctl start halab-camera@${camera}`),
    /** Whether the agent's container is running, and its restarts so far. */
    agentStatus: async (node: NodeName) =>
      (
        await on(
          node,
          `docker inspect -f '{{.State.Status}} {{.RestartCount}}' ctv-agent 2>/dev/null || echo missing`,
          true
        )
      ).stdout.trim(),
    /** The agent's log since `since` (ms). */
    agentLog: async (node: NodeName, since: number) =>
      (
        await on(
          node,
          `docker logs --since ${new Date(since).toISOString()} ctv-agent 2>&1 | grep -v -E 'EGL|ANGLE|eglInitialize|gl_display|ozone|viz_main|libopenh264|nvenc|h264_qsv|AMF|analyzeduration|Could not find codec' | tail -150`,
          true
        )
      ).stdout
  };
}

export type Faults = ReturnType<typeof faults>;

/** Patterns for an agent's processes, for killProcess. */
export const PROCESS = {
  renderer: '[v]ignette-native - --control',
  programMediamtx: '[m]ediamtx /app/data/obs/program',
  gatewayMediamtx: '[m]ediamtx /app/data/mediamtx/mediamtx.yml',
  moqPublisher: '[m]oq --relays-socket'
};
