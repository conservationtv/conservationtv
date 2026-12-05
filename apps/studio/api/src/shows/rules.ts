import { rule } from '@conservationtv/rules';
import { z } from 'zod';

// What a show lets be done with a stream, decided once for everyone who asks: the studio's controls, chat's commands
// and anything else that operates a show go through the same rule, so none is a way round another.

export const StreamStateSchema = z
  .enum(['ready', 'locked', 'disabled', 'undelivered', 'live'])
  .describe(
    "What a stream is now, for a show: a camera's that is `ready`, `locked`, `disabled` (switched off) or `undelivered`; or a pushed one that is `live` (someone is publishing it)."
  );
/** What a stream is now, for a show's lineup. */
export type StreamState = z.output<typeof StreamStateSchema>;

export const StreamUseSchema = z.object({
  allowed: z.boolean(),
  refusal: z
    .enum(['locked', 'switched_off', 'nothing_to_show'])
    .nullable()
    .describe(
      'Why not, when it is not: its camera is locked; its camera is switched off; or it has nothing to show (a pushed stream nobody publishes, or a source that is no camera).'
    )
});
/** Whether a stream may be used a given way in a show, and why not. */
export type StreamUse = z.output<typeof StreamUseSchema>;

const ALLOWED: StreamUse = { allowed: true, refusal: null };
const LOCKED: StreamUse = { allowed: false, refusal: 'locked' };
const SWITCHED_OFF: StreamUse = { allowed: false, refusal: 'switched_off' };
const NOTHING: StreamUse = { allowed: false, refusal: 'nothing_to_show' };

export const StreamUseRule = rule({
  id: 'show.use',
  title: 'Whether a stream may be added to a show, swapped in it, or take it over',
  description:
    'Locked means locked for everyone: a locked camera cannot be added, swapped or take over, from the studio or from chat, until an administrator unlocks it. A camera that is switched off cannot take over, since it is off every screen. A stream with nothing to show (a pushed one nobody is publishing, or one whose source is no camera) cannot be added to the lineup, though it can be armed to take over.',
  input: z.object({
    use: z.enum(['add', 'swap', 'takeover']),
    state: StreamStateSchema.nullable().describe('Null for a stream with nothing to show.')
  }),
  output: StreamUseSchema,
  // Locked first, whatever is asked; then what each use refuses beside it.
  run: ({ use, state }) => {
    if (state === 'locked') return LOCKED;
    if (use === 'takeover') return state === 'disabled' ? SWITCHED_OFF : ALLOWED;
    return use === 'add' && state === null ? NOTHING : ALLOWED;
  }
});
export type StreamUseInput = rule.input<typeof StreamUseRule>;
export type StreamUseOutput = rule.output<typeof StreamUseRule>;
