import { organisationAdmin, organisationMember } from '../roles.ts';

// The actions and roles shared by the stream topology an organisation owns: its networks, devices and the agents that
// run on them, its gateways, and its streams with their exposures and recorders.
//
// Every row binds to its organisation's scope through `organisation_id`, so `organisationMember` reads all of it and
// `organisationAdmin` manages it. Relationships between rows carry `organisation_id` in composite foreign keys, which
// keeps every reference inside one organisation in the database itself: an agent's network and host device, a
// stream's source device, a gateway's network, and an exposure's publisher and upstream (its gateway may be built in, so code checks that).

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

/** Actions a table adds to what its members and administrators may do. */
export interface AddedActions<Member extends readonly string[], Admin extends readonly string[]> {
  member: Member;
  admin: Admin;
}

/**
 * The topology's roles, with actions of a table's own added to what its members and administrators may do: those that
 * map to no SQL operation (`operate: []`), which the API checks rather than row-level security (src/permissions/).
 */
export function topologyRolesWith<const Member extends readonly string[], const Admin extends readonly string[]>(
  added: AddedActions<Member, Admin>
) {
  return {
    member: { ...topologyRoles.member, permissions: [...topologyRoles.member.permissions, ...added.member] },
    admin: { ...topologyRoles.admin, permissions: [...topologyRoles.admin.permissions, ...added.admin] }
  } as const;
}
