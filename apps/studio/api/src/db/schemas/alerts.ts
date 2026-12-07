import { withAccess } from '@conservationtv/umbrella';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid
} from 'drizzle-orm/pg-core';
import { ALERT_DESTINATION_KINDS, AlertTargetSchema, type AlertDestinationKind } from '../../alerts/kinds.ts';
import { INCIDENT_STATES, type IncidentState } from '../../alerts/incidents.ts';
import type { Affected } from '../../health/status.ts';
import { encrypted, json } from '../encrypted.ts';
import { organisationAdmin, organisationMember } from '../roles.ts';
import { organisations } from './organisations.ts';
import { topologyActions, topologyRoles } from './topology-access.ts';

// An organisation's alerts (src/alerts): where they go, and the incidents they are about. Members read both;
// administrators manage the destinations, and alone read where each one reaches (`alert_destination_target`). Incidents
// and their deliveries are written only by trusted code, the organisation's watcher (src/alerts/watcher.ts).

/**
 * Somewhere an organisation's alerts go: a webhook, a Discord channel or some email addresses, sent an alert when one
 * of its incidents opens and when it resolves (and, as each can, when it changes). `network_ids` narrows it to
 * incidents about something on those networks; null sends it every incident.
 */
export const alertDestinations = withAccess(
  pgTable(
    'alert_destination',
    {
      id: uuid('id')
        .primaryKey()
        .default(sql`uuidv7()`),
      organisationId: uuid('organisation_id')
        .notNull()
        .references(() => organisations.id, { onDelete: 'cascade' }),
      kind: text('kind').$type<AlertDestinationKind>().notNull(),
      name: text('name').notNull(),
      enabled: boolean('enabled').default(true).notNull(),
      /** Only incidents about something on one of these networks; null for every incident, wherever it is. */
      networkIds: uuid('network_ids').array(),
      /** When an alert last reached it, and why the last that didn't failed, while it still fails. */
      lastDeliveredAt: timestamp('last_delivered_at'),
      lastError: text('last_error'),
      createdAt: timestamp('created_at').defaultNow().notNull()
    },
    t => [
      unique('alert_destination_organisation_id').on(t.organisationId, t.id),
      check(
        'alert_destination_kind',
        sql.raw(`kind in (${ALERT_DESTINATION_KINDS.map(kind => `'${kind}'`).join(', ')})`)
      ),
      index('alert_destination_organisation_idx').on(t.organisationId)
    ]
  ),
  t => ({
    name: 'alertDestinations',
    scope: organisations.$access.scope.via(t.organisationId),
    immutable: [t.kind, t.createdAt],
    actions: topologyActions,
    roles: topologyRoles
  })
);

/** Where a destination reaches: a URL (with a webhook's signing secret) or addresses, encrypted. Administrators only. */
export const alertDestinationTargets = withAccess(
  pgTable(
    'alert_destination_target',
    {
      destinationId: uuid('destination_id').primaryKey(),
      organisationId: uuid('organisation_id')
        .notNull()
        .references(() => organisations.id, { onDelete: 'cascade' }),
      target: encrypted('alert_destination.target', json(AlertTargetSchema))('target').notNull(),
      updatedAt: timestamp('updated_at').defaultNow().notNull()
    },
    t => [
      foreignKey({
        name: 'alert_destination_target_destination_fk',
        columns: [t.organisationId, t.destinationId],
        foreignColumns: [alertDestinations.organisationId, alertDestinations.id]
      }).onDelete('cascade'),
      index('alert_destination_target_organisation_idx').on(t.organisationId)
    ]
  ),
  t => ({
    name: 'alertDestinationTargets',
    scope: organisations.$access.scope.via(t.organisationId),
    actions: topologyActions,
    roles: {
      admin: {
        label: 'Administrator',
        permissions: ['read', 'create', 'edit', 'remove'],
        assignableScopes: ['organisation'],
        includedIn: [organisationAdmin]
      }
    }
  })
);

/**
 * Something an organisation asks for that is failing of itself, as its status names it (src/health/status.ts, a
 * failing problem): one subject, why, and what that takes down. One at a time per subject is not resolved. `revision`
 * counts the changes alerts are sent for: opening, what it affects, and resolving.
 */
export const alertIncidents = withAccess(
  pgTable(
    'alert_incident',
    {
      id: uuid('id')
        .primaryKey()
        .default(sql`uuidv7()`),
      organisationId: uuid('organisation_id')
        .notNull()
        .references(() => organisations.id, { onDelete: 'cascade' }),
      subjectId: text('subject_id').notNull(),
      /** What the subject is and whose, as the status names it: `Camera`, `Tortoise cam`. */
      kind: text('kind').notNull(),
      name: text('name').notNull(),
      /** The network the subject is on, when it is on one; not a reference, since it outlives the network. */
      networkId: uuid('network_id'),
      state: text('state').$type<IncidentState>().notNull(),
      reasons: text('reasons').array().default([]).notNull(),
      affects: jsonb('affects').$type<Affected[]>().default([]).notNull(),
      revision: integer('revision').default(1).notNull(),
      /** When it was first found failing, and last. */
      firstSeenAt: timestamp('first_seen_at').notNull(),
      lastSeenAt: timestamp('last_seen_at').notNull(),
      /** When an open incident's subject was first found well again, while it stays well: it resolves after a while. */
      wellSince: timestamp('well_since'),
      openedAt: timestamp('opened_at'),
      resolvedAt: timestamp('resolved_at')
    },
    t => [
      unique('alert_incident_organisation_id').on(t.organisationId, t.id),
      uniqueIndex('alert_incident_unresolved_subject')
        .on(t.organisationId, t.subjectId)
        .where(sql`${t.state} <> 'resolved'`),
      check('alert_incident_state', sql.raw(`state in (${INCIDENT_STATES.map(state => `'${state}'`).join(', ')})`)),
      index('alert_incident_organisation_idx').on(t.organisationId, t.state)
    ]
  ),
  t => ({
    name: 'alertIncidents',
    scope: organisations.$access.scope.via(t.organisationId),
    actions: { read: ['select'] },
    roles: {
      reader: {
        label: 'Reader',
        permissions: ['read'],
        assignableScopes: ['organisation'],
        includedIn: [organisationMember, organisationAdmin]
      }
    }
  })
);

/**
 * One incident's alerts to one destination: the revision it was last sent (null until it has been), what the
 * destination answered that a later alert refers to (a Discord message's ID), and when to try again after a failure.
 */
export const alertDeliveries = withAccess(
  pgTable(
    'alert_delivery',
    {
      organisationId: uuid('organisation_id')
        .notNull()
        .references(() => organisations.id, { onDelete: 'cascade' }),
      incidentId: uuid('incident_id').notNull(),
      destinationId: uuid('destination_id').notNull(),
      deliveredRevision: integer('delivered_revision'),
      /** Whether its opening reached the destination: until it has, nothing later is sent but the opening. */
      opened: boolean('opened').default(false).notNull(),
      remoteId: text('remote_id'),
      attempts: integer('attempts').default(0).notNull(),
      nextAttemptAt: timestamp('next_attempt_at').defaultNow().notNull(),
      lastError: text('last_error'),
      updatedAt: timestamp('updated_at').defaultNow().notNull()
    },
    t => [
      primaryKey({ columns: [t.incidentId, t.destinationId] }),
      foreignKey({
        name: 'alert_delivery_incident_fk',
        columns: [t.organisationId, t.incidentId],
        foreignColumns: [alertIncidents.organisationId, alertIncidents.id]
      }).onDelete('cascade'),
      foreignKey({
        name: 'alert_delivery_destination_fk',
        columns: [t.organisationId, t.destinationId],
        foreignColumns: [alertDestinations.organisationId, alertDestinations.id]
      }).onDelete('cascade'),
      index('alert_delivery_destination_idx').on(t.destinationId)
    ]
  ),
  t => ({
    name: 'alertDeliveries',
    scope: organisations.$access.scope.via(t.organisationId),
    // Administrators forget a destination's deliveries as they switch it off (src/services/alerts.ts).
    actions: { read: ['select'], remove: ['delete'] },
    roles: {
      admin: {
        label: 'Administrator',
        permissions: ['read', 'remove'],
        assignableScopes: ['organisation'],
        includedIn: [organisationAdmin]
      }
    }
  })
);
