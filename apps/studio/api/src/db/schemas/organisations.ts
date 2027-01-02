import { resourceScope, withAccess } from '@conservationtv/umbrella';
import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { SETUP_STEPS, type SetupStep } from '../../organisations/setup-steps.ts';
import { globalAdmin, organisationAdmin, organisationMember, self } from '../roles.ts';
import { users } from './users.ts';

/**
 * Each organisation is its own `organisation` scope. Members may read it, its administrators rename it,
 * and only global administrators create or delete one. Creating and deleting organisations are trusted operations
 * (src/organisations/); `remove` is declared so that they can ask umbrella who may, but the application role has no
 * `delete` privilege. Deleting one is soft: it sets `deleted_at` and leaves the row, its topology and its reports
 * (deleteOrganisation), so no single transaction deletes an organisation's whole history.
 *
 * `setup_step` is where its people are in getting started (src/organisations/setup-steps.ts): a new organisation
 * starts at the first step, and none means it is set up, or was skipped, so the studio no longer offers it. Those
 * made before getting started existed have none.
 */
export const organisations = withAccess(
  pgTable(
    'organisation',
    {
      id: uuid('id')
        .primaryKey()
        .default(sql`uuidv7()`),
      name: text('name').notNull(),
      setupStep: text('setup_step').$type<SetupStep>(),
      createdAt: timestamp('created_at').defaultNow().notNull(),
      deletedAt: timestamp('deleted_at')
    },
    t => [
      check(
        'organisation_setup_step',
        sql`${t.setupStep} is null or ${sql.raw(`setup_step in (${SETUP_STEPS.map(step => `'${step}'`).join(', ')})`)}`
      )
    ]
  ),
  t => ({
    name: 'organisations',
    scope: resourceScope({ name: 'organisation', key: t.id }),
    immutable: [t.createdAt, t.deletedAt],
    actions: { read: ['select'], edit: ['update'], remove: ['delete'] },
    // Deleting an organisation revokes every grant at it too, so only trusted code does (deleteOrganisation).
    trusted: ['remove'],
    roles: {
      member: {
        label: 'Member',
        permissions: ['read'],
        assignableScopes: ['organisation'],
        includedIn: [organisationMember]
      },
      admin: {
        label: 'Administrator',
        permissions: ['read', 'edit'],
        assignableScopes: ['organisation'],
        includedIn: [organisationAdmin]
      },
      globalAdmin: {
        label: 'Global administrator',
        permissions: ['read', 'remove'],
        assignableScopes: ['global'],
        includedIn: [globalAdmin]
      }
    }
  })
);

/**
 * Who belongs to an organisation. Members read every membership of their organisations, and everyone reads their own.
 * Joining is an accepted invitation (`organisationInvitations`). Every write here is trusted code, because joining and
 * leaving change grants in the same transaction: `remove` is declared so those operations can ask umbrella who may,
 * and the application role has only `select`.
 */
export const organisationMemberships = withAccess(
  pgTable(
    'organisation_membership',
    {
      id: uuid('id')
        .primaryKey()
        .default(sql`uuidv7()`),
      organisationId: uuid('organisation_id')
        .notNull()
        .references(() => organisations.id, { onDelete: 'cascade' }),
      userId: text('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      createdAt: timestamp('created_at').defaultNow().notNull()
    },
    t => [
      unique('organisation_membership_organisation_user').on(t.organisationId, t.userId),
      index('organisation_membership_user_idx').on(t.userId)
    ]
  ),
  t => ({
    name: 'organisationMemberships',
    scopes: {
      organisation: organisations.$access.scope.via(t.organisationId),
      account: users.$access.scope.via(t.userId)
    },
    immutable: [t.createdAt],
    // `grant`: give members roles and take them away (`organisations.members.grantAdmin` and the rest), which changes
    // grants rather than rows, as trusted code.
    actions: { read: ['select'], remove: ['delete'], grant: [] },
    // Leaving changes grants too, so only trusted code does (endMembership).
    trusted: ['remove'],
    roles: {
      own: {
        label: 'Own memberships',
        permissions: ['read'],
        assignableScopes: ['user'],
        includedIn: [self]
      },
      directory: {
        label: 'Member directory',
        permissions: ['read'],
        assignableScopes: ['organisation'],
        includedIn: [organisationMember]
      },
      admin: {
        label: 'Administrator',
        permissions: ['read', 'remove', 'grant'],
        assignableScopes: ['organisation'],
        includedIn: [organisationAdmin]
      }
    }
  })
);

/**
 * What an organisation's members see of each other: one per membership, created on joining and deleted with
 * the membership. The account behind it stays private. Members read the directory; each person edits their own
 * profiles, and administrators edit any in their organisation.
 */
export const organisationProfiles = withAccess(
  pgTable(
    'organisation_profile',
    {
      organisationId: uuid('organisation_id').notNull(),
      userId: text('user_id').notNull(),
      displayName: text('display_name').notNull()
    },
    t => [
      primaryKey({ columns: [t.organisationId, t.userId] }),
      foreignKey({
        name: 'organisation_profile_membership_fk',
        columns: [t.organisationId, t.userId],
        foreignColumns: [organisationMemberships.organisationId, organisationMemberships.userId]
      }).onDelete('cascade'),
      index('organisation_profile_user_idx').on(t.userId)
    ]
  ),
  t => ({
    name: 'organisationProfiles',
    scopes: {
      organisation: organisations.$access.scope.via(t.organisationId),
      account: users.$access.scope.via(t.userId)
    },
    actions: { read: ['select'], edit: ['update'] },
    roles: {
      owner: {
        label: 'Own profiles',
        permissions: ['read', 'edit'],
        assignableScopes: ['user'],
        includedIn: [self]
      },
      directory: {
        label: 'Member directory',
        permissions: ['read'],
        assignableScopes: ['organisation'],
        includedIn: [organisationMember]
      },
      admin: {
        label: 'Administrator',
        permissions: ['read', 'edit'],
        assignableScopes: ['organisation'],
        includedIn: [organisationAdmin]
      }
    }
  })
);
