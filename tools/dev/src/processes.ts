// Child processes, each leading a group of its own, so stopping one also stops what it started (pnpm's scripts, the
// Workers runtime) and Ctrl-C reaches only the supervisor, which stops them in order.

import { spawn, type ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

// Escape sequences for colour and cursor movement, which the page would show as text.
// oxlint-disable-next-line no-control-regex -- ANSI escapes start with the escape character.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** How long a process has to stop before it is killed: longer than the agent gives its own runtimes (10 s). */
const STOP_DEADLINE_MS = 15_000;

export interface Command {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface Running {
  child: ChildProcess;
  /** Resolves with the exit code once it ends (null when a signal ended it, or it never started). */
  exited: Promise<number | null>;
}

/** Starts `command`, giving `line` each line it writes. `stdout`, given, takes standard output's lines instead. */
export function run(command: Command, line: (text: string) => void, stdout = line): Running {
  const child = spawn(command.command, command.args, {
    cwd: command.cwd,
    env: command.env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  createInterface({ input: child.stdout }).on('line', text => stdout(text.replace(ANSI, '')));
  createInterface({ input: child.stderr }).on('line', text => line(text.replace(ANSI, '')));
  const exited = new Promise<number | null>(resolve => {
    child.on('exit', code => resolve(code));
    child.on('error', error => {
      line(`${command.command} can't be started: ${error.message}`);
      resolve(null);
    });
  });
  return { child, exited };
}

/** Signals a process, or (a negative id) a whole group: false when there is none. */
function signal(id: number, name: NodeJS.Signals | 0): boolean {
  try {
    process.kill(id, name);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stops a process and everything it started. `leaderOnly` signals just the process, for one that stops its own
 * children in order, as the agent does; whatever is left of the group at the deadline is killed either way.
 */
export async function stop({ child }: Running, leaderOnly: boolean): Promise<void> {
  if (child.pid === undefined) return;
  const group = -child.pid;
  signal(leaderOnly ? child.pid : group, 'SIGTERM');
  const deadline = Date.now() + STOP_DEADLINE_MS;
  while (signal(group, 0) && Date.now() < deadline) await sleep(50);
  signal(group, 'SIGKILL');
}

/** Whether anything accepts connections on a port of this machine, on either loopback address. */
export async function portTaken(port: number): Promise<boolean> {
  const answers = ['127.0.0.1', '::1'].map(
    host =>
      new Promise<boolean>(resolve => {
        const socket = connect({ host, port });
        const settle = (taken: boolean) => {
          socket.destroy();
          resolve(taken);
        };
        socket.once('connect', () => settle(true));
        socket.once('error', () => settle(false));
      })
  );
  return (await Promise.all(answers)).includes(true);
}
