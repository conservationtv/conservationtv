import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from 'node:worker_threads';

const SUBJECT =
  'The state is one comment (`comment`) from a TypeScript codebase, the path of its file (`path`) and the code that follows it (`code`).';

export const QUESTIONS = {
  narration: `${SUBJECT} Does the comment only restate or summarise what the code, its names or its types already say?`,
  design: `${SUBJECT} Does the comment explain a decision, design, workaround, invariant or surprising behaviour of this codebase's own code?`,
  external: `${SUBJECT} Does the comment state a rule or behaviour of something outside this codebase (a dependency, platform, runtime, browser, vendor, protocol or standard) that the code must work around and cannot change?`,
  contract: `${SUBJECT} Does the comment document what callers of a function, type or value can rely on: its parameters, results, errors or guarantees?`,
  adds: `${SUBJECT} Does the comment tell a reader something that the code, its names and its types do not already say?`
} as const;

export type Purpose = keyof typeof QUESTIONS;

export const PURPOSES = Object.keys(QUESTIONS) as Purpose[];

/** Jev's probability that each question's answer is yes, asked independently. */
export type Probabilities = Record<Purpose, number>;

export type CommentState = { path: string; comment: string; code: string };

type Noul = { type: 'noul'; instructions: string };

export type JevRequest = { model: string; state: CommentState; questions: Record<Purpose, Noul> };

export type JevResult = { answers: Record<Purpose, { noul: number }> } | { error: string };

export type WorkerRequest = { id: number; signal: Int32Array; key: string; requests: JevRequest[] };

export type WorkerReply = { id: number; results: JevResult[] };

const RUBRIC_VERSION = 3;
const TIMEOUT_MS = 120_000;

let connection: { worker: Worker; replies: MessagePort } | null = null;
let nextId = 0;
let warned = false;

function connect(): { worker: Worker; replies: MessagePort } {
  if (connection !== null) return connection;
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL('./jev-worker.ts', import.meta.url), {
    workerData: { replies: port2 },
    transferList: [port2]
  });
  worker.unref();
  port1.unref();
  connection = { worker, replies: port1 };
  return connection;
}

function warnOnce(message: string): void {
  if (warned) return;
  warned = true;
  console.warn(`comments/no-unjustified-comments: Jev unavailable, comments left unjudged (${message})`);
}

function askWorker(key: string, requests: JevRequest[]): JevResult[] | null {
  const { worker, replies } = connect();
  const id = nextId++;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const message: WorkerRequest = { id, signal, key, requests };
  worker.postMessage(message);
  if (Atomics.wait(signal, 0, 0, TIMEOUT_MS) === 'timed-out') return null;
  for (let received = receiveMessageOnPort(replies); received; received = receiveMessageOnPort(replies)) {
    const reply: WorkerReply = received.message;
    if (reply.id === id) return reply.results;
  }
  return null;
}

function cachePath(directory: string, request: JevRequest): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([RUBRIC_VERSION, request.model, request.questions, request.state]))
    .digest('hex');
  return join(directory, `${hash}.json`);
}

function readCached(path: string): Probabilities | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function writeCached(directory: string, path: string, probabilities: Probabilities): void {
  mkdirSync(directory, { recursive: true });
  const temporary = `${path}.${process.pid}.${nextId}.tmp`;
  writeFileSync(temporary, JSON.stringify(probabilities));
  renameSync(temporary, path);
}

/**
 * Jev's probabilities for what each comment does, from the cache under `cacheDirectory` or, for the rest, one
 * request per comment sent together. `null` for a comment Jev could not judge: no `TYPESAFE_API_KEY`, or a failed
 * request.
 */
export function judge(states: CommentState[], model: string, cacheDirectory: string): (Probabilities | null)[] {
  const questions = Object.fromEntries(
    PURPOSES.map(purpose => [purpose, { type: 'noul', instructions: QUESTIONS[purpose] }])
  ) as Record<Purpose, Noul>;
  const requests: JevRequest[] = states.map(state => ({ model, state, questions }));
  const paths = requests.map(request => cachePath(cacheDirectory, request));
  const verdicts = paths.map(readCached);
  const missing = verdicts.flatMap((verdict, index) => (verdict === null ? [index] : []));
  if (missing.length === 0) return verdicts;

  const key = process.env.TYPESAFE_API_KEY;
  if (key === undefined || key === '') {
    warnOnce('TYPESAFE_API_KEY is not set');
    return verdicts;
  }
  const results = askWorker(
    key,
    missing.map(index => requests[index])
  );
  if (results === null) {
    warnOnce(`no answer within ${TIMEOUT_MS / 1000} s`);
    return verdicts;
  }
  results.forEach((result, position) => {
    if ('error' in result) return warnOnce(result.error);
    const index = missing[position];
    const { answers } = result;
    verdicts[index] = Object.fromEntries(PURPOSES.map(purpose => [purpose, answers[purpose].noul])) as Probabilities;
    writeCached(cacheDirectory, paths[index], verdicts[index]);
  });
  return verdicts;
}
