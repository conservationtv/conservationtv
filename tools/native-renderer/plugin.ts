import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const agent = process.env.AGENT ?? fileURLToPath(new URL('../../target/debug/ctv-agent', import.meta.url));
export const prefix = 'rtmp://127.0.0.1/inputs/';
export const streams = ['00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'];
type LiveProps = { url: string; video: boolean };
export type Input = { kind: string; props: LiveProps };
type Result = { input?: Input; recreate?: boolean };

type PendingCall = { resolve: (value: Result) => void; reject: (err: Error) => void };

// The models share the runtime's JSON-lines envelopes. Each scene supplies its own sources and placements.
type Canvas = { width: number; height: number; frameRate: number };
type Recording = { id: string; kind: 'record'; directory: string };
type Configure = { type: 'configure'; statsSeconds?: number; encoding: Canvas; outputs: Recording[] };
type Layers = { type: 'layers'; layers: string[] };
type Asset = { name: string; hash: string };
type Assets = { version: string; entries: Asset[] };
type Setup = { kind: 'setup'; id: string; canvas: Canvas; assets: Assets; serve: Record<string, never> };
type Source = { id: string; kind: string };
type Scene = { id: string; items: Placement[]; audio: string[] };
type Placement = { id: string; sourceId: string; visible: boolean };
type Snapshot = {
  id: string;
  revision: number;
  canvas: Canvas;
  sources: Source[];
  activeScene: string;
  scenes: Scene[];
};
type Update = { kind: 'update'; snapshot: Snapshot };
type Restart = { kind: 'media:restart'; sourceId: string };
type MediaEvent = { kind: 'event'; event: Restart };
type Stream = { type: 'stream'; layer?: string; message: Setup | Update | MediaEvent };

export function control(stdin: Writable) {
  return (command: Configure | Layers | Stream) => stdin.write(JSON.stringify(command) + '\n');
}

export function plugin(bug?: string) {
  const child = spawn(agent, ['native-source'], {
    env: { ...process.env, CTV_AGENT_NATIVE_INPUTS: prefix + (bug === 'wrong-path' ? 'wrong/' : '') + '{streamId}' },
    stdio: ['pipe', 'pipe', 'inherit']
  });
  const pending = new Map<number, PendingCall>();
  let serial = 0;
  const closed = new Promise<void>(resolve =>
    child.on('close', () => {
      for (const call of pending.values()) call.reject(new Error('plugin exited'));
      resolve();
    })
  );
  createInterface({ input: child.stdout }).on('line', line => {
    const { id, result, error } = JSON.parse(line);
    const call = pending.get(id)!;
    pending.delete(id);
    if (error) call.reject(new Error(error.message));
    else call.resolve(result);
  });
  function send(method: string, handle: string, streamId: string, video?: boolean, width = 640) {
    const id = ++serial;
    const size = { width, height: 360 };
    const kind = 'ctv-stream';
    const source = { id: handle, kind, size, props: { size, organisationId: streams[0], streamId, video } };
    const params = { kind, handle, source, context: { canvas: size } };
    return new Promise<Result>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  return {
    send,
    next: () => String(serial + 1),
    close: async () => {
      child.stdin.end();
      await closed;
    }
  };
}
