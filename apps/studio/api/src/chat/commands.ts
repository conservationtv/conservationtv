import { STANDARD_WORDS } from '@conservationtv/chat';
import { z } from 'zod';

/** The word a command is used by, after its `!`: lowercase letters, digits, `-` and `_`, and none a standard one's. */
export const ChatCommandNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/u, 'Lowercase letters, digits, `-` and `_`, at most 40')
  .refine(name => !STANDARD_WORDS.has(name), 'A standard command is used by that word')
  .describe('The word the command is used by, without its `!`: not one a standard command is used by.');
export type ChatCommandName = z.output<typeof ChatCommandNameSchema>;

export const ReplyActionSchema = z
  .strictObject({ kind: z.literal('reply'), text: z.string().min(1).max(400) })
  .describe('What the command does: `reply`, saying `text` in chat.');
export type ReplyAction = z.output<typeof ReplyActionSchema>;

/** What a command does: it replies. */
export const ChatCommandActionSchema = ReplyActionSchema;
export type ChatCommandAction = z.output<typeof ChatCommandActionSchema>;
