import { withAccess } from '@conservationtv/umbrella';
import { sql } from 'drizzle-orm';
import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { organisations } from './organisations.ts';
import { observationAccess } from './report-access.ts';

/**
 * Which device was given a piece of work, and why (src/control): a network's active agent (`kind` `network`, the
 * network as `subjectId`) or an output's device (`output`, the output). `deviceId` is who holds it from then on, null
 * for nobody; `previousDeviceId` who held it before. `cause` is `quiet` when the organisation's controller moved it to
 * a standby because its holder had stopped answering (`detail` says for how long), and `command` when someone changed
 * it. Neither device nor subject is a reference: a decision stays when what it names is deleted. Written only by the
 * controller, read by the organisation's members.
 */
export const decisions = withAccess(
  pgTable(
    'decision',
    {
      id: uuid('id')
        .primaryKey()
        .default(sql`uuidv7()`),
      organisationId: uuid('organisation_id')
        .notNull()
        .references(() => organisations.id, { onDelete: 'cascade' }),
      kind: text('kind', { enum: ['network', 'output'] }).notNull(),
      subjectId: uuid('subject_id').notNull(),
      deviceId: uuid('device_id'),
      previousDeviceId: uuid('previous_device_id'),
      cause: text('cause', { enum: ['quiet', 'command'] }).notNull(),
      detail: text('detail'),
      decidedAt: timestamp('decided_at').defaultNow().notNull()
    },
    t => [index('decision_subject_idx').on(t.organisationId, t.subjectId, t.decidedAt)]
  ),
  t => ({
    name: 'decisions',
    scope: organisations.$access.scope.via(t.organisationId),
    ...observationAccess
  })
);
