import type { Observable, Subscription } from 'rxjs';
import { z } from 'zod';
import type { EventData, Journal } from './journal.ts';

const ApplySchema = z.object({
  state: z.string(),
  revision: z.string().nullable(),
  error: z.string().optional(),
  attempt: z.number().optional()
});
type Apply = z.output<typeof ApplySchema>;

const RuntimeSchema = z.object({
  state: z.string().nullable().optional().catch(undefined),
  pid: z.number().nullable().optional().catch(undefined),
  restarts: z.number().optional().catch(undefined),
  lastError: z.string().nullable().optional().catch(undefined)
});
type Runtime = z.output<typeof RuntimeSchema>;

const SystemStateSchema = z.record(z.string(), z.object({ apply: ApplySchema, runtime: RuntimeSchema }));
type SystemState = z.output<typeof SystemStateSchema>;
/** One key's status. */
interface KeyState {
  apply: Apply;
  runtime: Runtime;
}

type Event = [type: string, data: EventData];

const PROCESS_EVENTS = new Map([
  ['running', 'process.started'],
  ['crashed', 'process.crashed'],
  ['stopped', 'process.stopped']
]);

function specEvents(key: string, now: KeyState, before: KeyState | undefined, accepted: Map<string, string | null>) {
  const { state, revision } = now.apply;
  const moved = state !== before?.apply.state || revision !== before.apply.revision;
  if (!moved) return [];
  if (state === 'failed') {
    const event: Event = ['spec.failed', { key, error: now.apply.error ?? null, attempt: now.apply.attempt ?? null }];
    return [event];
  }
  if (state !== 'applied') return [];
  const first = !accepted.has(key);
  const changed = accepted.get(key) !== revision;
  accepted.set(key, revision);
  const event: Event = ['spec.applied', { key, revision }];
  return first || !changed ? [] : [event];
}

function processMoved(now: Runtime, before: Runtime | undefined): boolean {
  if (before === undefined) return now.state !== 'stopped';
  return now.state !== before.state || now.pid !== before.pid;
}

function processEvents(key: string, now: KeyState, before: KeyState | undefined): Event[] {
  const type = PROCESS_EVENTS.get(now.runtime.state ?? '');
  if (type === undefined || !processMoved(now.runtime, before?.runtime)) return [];
  const { pid = null, restarts = null, lastError = null } = now.runtime;
  return [[type, { key, pid, restarts, error: lastError }]];
}

function errorEvents(key: string, now: KeyState, before: KeyState | undefined): Event[] {
  const error = now.runtime.lastError ?? null;
  const said = before?.runtime.lastError ?? null;
  if (error === null || error === said || now.runtime.state === 'crashed') return [];
  return [['runtime.error', { key, error }]];
}

/** Write each change of the system's status to the journal as events, until unsubscribed. */
export function journalSystem(status$: Observable<object>, journal: Journal): Subscription {
  let previous: SystemState = {};
  const accepted = new Map<string, string | null>();
  return status$.subscribe({
    next: status => {
      const current = SystemStateSchema.parse(status);
      for (const [key, now] of Object.entries(current)) {
        const before = previous[key];
        const events = [
          ...specEvents(key, now, before, accepted),
          ...processEvents(key, now, before),
          ...errorEvents(key, now, before)
        ];
        for (const [type, data] of events) journal.event(type, data);
      }
      previous = current;
    },
    error: () => undefined
  });
}
