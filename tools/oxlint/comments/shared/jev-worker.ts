import { parentPort, workerData, type MessagePort } from 'node:worker_threads';

import type { JevRequest, JevResult, WorkerReply, WorkerRequest } from './jev.ts';

const ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const CONCURRENCY = 8;
const ATTEMPTS = 4;

const replies: MessagePort = workerData.replies;

function retryDelayMs(response: Response | null, attempt: number): number {
  const header = Number(response?.headers.get('retry-after'));
  return Number.isFinite(header) && header > 0 ? header * 1000 : 500 * 2 ** attempt;
}

async function ask(key: string, request: JevRequest): Promise<JevResult> {
  let failure = 'no attempt';
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    let response: Response | null = null;
    try {
      response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify(request)
      });
      if (response.ok) return { answers: (await response.json()).answers };
      failure = `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`;
      if (response.status !== 429 && response.status !== 529) return { error: failure };
    } catch (error) {
      failure = String(error);
    }
    await new Promise(resolve => setTimeout(resolve, retryDelayMs(response, attempt)));
  }
  return { error: failure };
}

async function askAll(key: string, requests: JevRequest[]): Promise<JevResult[]> {
  const results: JevResult[] = new Array(requests.length);
  let next = 0;
  const lane = async () => {
    while (next < requests.length) {
      const index = next++;
      results[index] = await ask(key, requests[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, requests.length) }, lane));
  return results;
}

parentPort?.on('message', async ({ id, signal, key, requests }: WorkerRequest) => {
  const reply: WorkerReply = { id, results: await askAll(key, requests) };
  replies.postMessage(reply);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
