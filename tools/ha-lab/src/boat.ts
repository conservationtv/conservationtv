import { BoatApi, Configuration, execCommand, ResponseError, waitUntilReady } from '@boatdev/sdk';

import { setting, SETTINGS_FILE } from './config.ts';

// Boat VMs through the SDK: create, run a script, power-cycle, delete.

let api: BoatApi | undefined = undefined;

/** The Boat client, with the lab's API key (BOAT_API_KEY, from the environment or the settings file). */
export function boat(): BoatApi {
  if (api) return api;
  const key = setting('BOAT_API_KEY');
  if (!key) throw new Error(`No Boat API key: set BOAT_API_KEY, in the environment or in ${SETTINGS_FILE}`);
  api = new BoatApi(new Configuration({ basePath: 'https://boat.dev/api/v1', accessToken: key }));
  return api;
}

export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

export class RemoteError extends Error {
  constructor(
    readonly vm: string,
    readonly ran: Ran,
    script: string
  ) {
    super(
      `${vm}: exit ${ran.code}\n--- script\n${script.slice(0, 400)}\n--- stderr\n${ran.stderr.slice(-2000)}\n--- stdout\n${ran.stdout.slice(-1000)}`
    );
  }
}

/** A VM as `sh` needs it: its name for messages, its id for Boat. */
export interface VmRef {
  name: string;
  id: string;
}

/** How `sh` runs a script: how long it may take (default 120 s), and whether a non-zero exit is an answer, not an error. */
export interface ShOptions {
  timeoutSeconds?: number;
  allowFail?: boolean;
}

/** What Boat answers for a command that ran to its end, as far as the lab reads it. */
interface ExecResult {
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
}

/** Whether an exec failed because the VM didn't answer (it is rebooting), not because of the command. */
function unanswered(error: Error): boolean {
  const message = error.message;
  return message.includes('sandbox_unresponsive') || message.includes(': 502') || message.includes(': 503');
}

/** Runs `command` on a VM, asking again every ten seconds while the VM doesn't answer, until `deadline` (ms). */
async function execUntilAnswered(
  vm: VmRef,
  command: string,
  timeoutSeconds: number,
  deadline: number
): Promise<ExecResult> {
  for (;;) {
    // Only a VM that didn't answer is asked again, and only until the deadline: any other failure is thrown on.
    try {
      // SAFETY: `execCommand` waits for the command, so Boat answers `command.finished` (CommandResponse), which has
      // these fields; a `command.started` answer has none of them and reads as an exit code of null.
      return (await explained(
        execCommand(boat(), vm.id, command, undefined, timeoutSeconds),
        `exec on ${vm.name}`
      )) as ExecResult;
    } catch (error) {
      if (!(error instanceof Error) || !unanswered(error) || Date.now() > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 10_000));
    }
  }
}

/** Runs `script` with bash on a VM, as its user (sudo needs no password), and fails unless it exits 0. */
export async function sh(vm: VmRef, script: string, options: ShOptions = {}): Promise<Ran> {
  const command = `bash -c ${quote(`set -euo pipefail\n${script}`)}`;
  // A VM that is rebooting (a power-loss fault) doesn't answer for a minute or two: keep asking for up to five.
  const deadline = Date.now() + 300_000;
  const timeoutSeconds = Math.min(options.timeoutSeconds ?? 120, 600);
  const result = await execUntilAnswered(vm, command, timeoutSeconds, deadline);
  // What Boat left out reads as empty; a timed-out or failed script throws unless the caller allows failure.
  const ran: Ran = { code: result.exitCode ?? null, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  if (result.timedOut) ran.stderr += '\n(timed out)';
  if (ran.code !== 0 && !options.allowFail) throw new RemoteError(vm.name, ran, script);
  return ran;
}

export function quote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** Boat's errors carry the reason in the response body: rethrown with it. */
export async function explained<T>(call: Promise<T>, what: string): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof ResponseError)) throw error;
    const response = error.response;
    throw new Error(`${what}: ${response.status} ${await response.text().catch(() => '')}`, { cause: error });
  }
}

export async function createVm(name: string, type: 'small' | 'default' | 'large', ttlSeconds: number) {
  const created = await explained(
    boat().create({
      createSandboxRequest: { name, type, ttlSeconds, network: { mode: 'open' }, labels: { lab: 'ha-lab' } }
    }),
    `create ${name}`
  );
  const id = created.sandbox.id;
  const ready = await waitUntilReady(boat(), id, { timeoutMs: 600_000, intervalMs: 3000 });
  return { id, ipv6: ready.ip ?? '' };
}

export async function vmState(id: string): Promise<string> {
  const got = await boat().get({ sandboxId: id });
  return got.sandbox.state;
}

/** Power-cycles a VM without touching its disk: a site machine losing power and booting again. */
export async function powerCycle(id: string): Promise<void> {
  await boat().recover({ sandboxId: id });
}

export async function extendVm(id: string, ttlSeconds: number): Promise<void> {
  await boat().update({ sandboxId: id, updateSandboxRequest: { ttlSeconds } });
}

export async function deleteVm(id: string): Promise<void> {
  await boat().deleteSandbox({ sandboxId: id, xAsciiConfirmDelete: id });
}
