import { organisationAdmin, organisationMember } from '../roles.ts';

export const topologyActions = {
  read: ['select'],
  create: ['insert'],
  edit: ['update'],
  remove: ['delete']
} as const;

export const topologyRoles = {
  member: {
    label: 'Member',
    permissions: ['read'],
    assignableScopes: ['organisation'],
    includedIn: [organisationMember]
  },
  admin: {
    label: 'Administrator',
    permissions: ['read', 'create', 'edit', 'remove'],
    assignableScopes: ['organisation'],
    includedIn: [organisationAdmin]
  }
} as const;
