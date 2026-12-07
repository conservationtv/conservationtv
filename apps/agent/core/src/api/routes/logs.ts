import { operationVersion, validator, versionMismatch } from '@conservationtv/versioned-api/server';
import { Hono } from 'hono';
import { describeRoute } from 'hono-openapi';
import { map } from 'rxjs';
import { z } from 'zod';
import { type LogPosition, useLogTail } from '../../reporting/log-tail.ts';
import type { AgentEnv } from '../app.ts';
import { eventStream } from '../event-stream.ts';
import { invalidRequest } from '../openapi.ts';

// The agent's own log lines, as it keeps them in memory (reporting/log-tail.ts): read at once, or followed as they are
// logged. Any peer the agent serves may read them, as it may read the agent's runtimes.

const LogsQuerySchema = z.object({
  run: z.string().optional().describe('The run `after` is a sequence number of, as the last answer named it.'),
  after: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Only the lines after this sequence number: the last one heard, to carry on from it. Ignored unless `run` is the agent’s current run.'
    )
});
type LogsQuery = z.output<typeof LogsQuerySchema>;

/** Where the query says its reader has got to, if it says both the run and the line. */
function positionOf({ run, after }: LogsQuery): LogPosition | undefined {
  if (run === undefined || after === undefined) return undefined;
  return { run, sequence: after };
}

export default new Hono<AgentEnv>()
  .get(
    '/',
    describeRoute({
      operationId: 'logs.list',
      ...operationVersion(1),
      summary: "Read the agent's latest log lines",
      description:
        'The lines the agent has logged, oldest first, up to the last thousand, each with its `sequence` number: one more than the line before. With `run` and `after`, only the lines after that one. Sequence numbers start again when the agent does: `run` names the ones these are, and a `run` that is not the current one is ignored, with every line kept given instead.',
      responses: { 200: { description: 'The lines' }, 400: invalidRequest, 412: versionMismatch }
    }),
    validator('query', LogsQuerySchema),
    c => {
      const query = c.req.valid('query');
      const tail = useLogTail();
      const lines = tail.latest(positionOf(query));
      c.header('Cache-Control', 'no-store');
      return c.json({ run: tail.run, lines }, 200);
    }
  )
  .get(
    '/events',
    describeRoute({
      operationId: 'logs.events',
      ...operationVersion(1),
      summary: "Follow the agent's log lines",
      description:
        'A `text/event-stream` of the agent’s log lines, each a `lines` event with the data `logs.list` answers (`{"run": …, "lines": […]}`): first one with every line kept, as `logs.list` would give them (perhaps none), then one for each line as it is logged, with a `ping` when nothing has been for a while. The stream ends after ten minutes: ask again with the `run` and the last `sequence` heard as `after` to carry on without hearing a line twice. A `run` other than the one asked about means the agent started again: its lines start over.',
      responses: {
        200: { description: 'The events', content: { 'text/event-stream': { schema: { type: 'string' } } } },
        400: invalidRequest,
        412: versionMismatch
      }
    }),
    validator('query', LogsQuerySchema),
    c => {
      const query = c.req.valid('query');
      const tail = useLogTail();
      const batches = tail.follow(positionOf(query));
      const events = batches.pipe(map(lines => ({ event: 'lines', data: JSON.stringify({ run: tail.run, lines }) })));
      c.header('Content-Type', 'text/event-stream');
      c.header('Cache-Control', 'no-store');
      return c.body(eventStream(events), 200);
    }
  );
