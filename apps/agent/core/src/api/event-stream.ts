import { type Observable, Subscription } from 'rxjs';

// What the agent API follows as Server-Sent Events (a camera's state, the agent's logs): each event as it comes, a
// `ping` when nothing has for a while, so a reader that has gone is noticed by the write failing, and an end after a
// while, so no stream is left open for good. The reader going away cancels the stream (which iroh-http does when the
// peer stops reading, or its connection closes), and that stops everything here: what is followed is followed only
// while someone reads it.

/** How often a quiet stream says it is still there. */
const HEARTBEAT_MS = 15_000;
/** How long a stream lasts before its reader is to ask again. */
const LIFETIME_MS = 10 * 60_000;

const encoder = new TextEncoder();

/** One event of a stream: what it is called, and its data, on one line. */
export interface ServerSentEvent {
  event: string;
  data: string;
}

/** One event, as `text/event-stream` frames it. */
function frame({ event, data }: ServerSentEvent): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${data}\n\n`);
}

/** The events as an event stream's body, ended when they complete, after `LIFETIME_MS`, or when it is cancelled. */
export function eventStream(events: Observable<ServerSentEvent>): ReadableStream<Uint8Array> {
  const timers: NodeJS.Timeout[] = [];
  const following = new Subscription();
  const stop = () => {
    following.unsubscribe();
    for (const timer of timers) clearTimeout(timer);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const end = () => {
        stop();
        controller.close();
      };
      timers.push(setInterval(() => controller.enqueue(frame({ event: 'ping', data: '' })), HEARTBEAT_MS));
      timers.push(setTimeout(end, LIFETIME_MS));
      following.add(
        events.subscribe({
          next: event => controller.enqueue(frame(event)),
          complete: end
        })
      );
    },
    cancel() {
      stop();
    }
  });
}
