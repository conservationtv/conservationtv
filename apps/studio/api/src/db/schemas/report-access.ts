import { organisationAdmin, organisationMember } from '../roles.ts';

export const observationAccess = {
  actions: { read: ['select'] },
  roles: {
    reader: {
      label: 'Reader',
      permissions: ['read'],
      assignableScopes: ['organisation'],
      includedIn: [organisationMember, organisationAdmin]
    }
  }
} as const;
