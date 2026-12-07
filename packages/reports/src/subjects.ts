import { z } from 'zod';

export const SUBJECT_KINDS = [
  'network',
  'device',
  'agent',
  'stream',
  'exposure',
  'program',
  'forward',
  'preview',
  'recorder',
  'channel'
] as const;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SUBJECT_ID = new RegExp(`^(?:(?:${SUBJECT_KINDS.join('|')}):${UUID}|external:\\S.{0,499})$`);

export const SubjectIdSchema = z
  .string()
  .regex(SUBJECT_ID)
  .describe(
    "What the report is about: `<kind>:<id>` for a network, device, agent, stream or exposure, an output's programme (by the output's ID), one of its forwards, previews or recorders, or a channel it goes out to (lowercase ID), or `external:<name>` for anything else."
  );
export type SubjectId = z.output<typeof SubjectIdSchema>;

export const deviceSubject = (deviceId: string): SubjectId => `device:${deviceId}`;

export const exposureSubject = (exposureId: string): SubjectId => `exposure:${exposureId}`;

export const programSubject = (outputId: string): SubjectId => `program:${outputId}`;

export const forwardSubject = (forwardId: string): SubjectId => `forward:${forwardId}`;

export const previewSubject = (previewId: string): SubjectId => `preview:${previewId}`;

export const recorderSubject = (recorderId: string): SubjectId => `recorder:${recorderId}`;

/** A channel an output goes out to, as a subject: what its platform says of it, as the output's agent reads it. */
export const channelSubject = (channelId: string): SubjectId => `channel:${channelId}`;
