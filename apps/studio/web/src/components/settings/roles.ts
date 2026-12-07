import type { Member } from '@conservationtv/studio-sdk';

export type ListedMember = Member['members'][number];

export type HeldRole = ListedMember['roles'][number];

export const MEMBER_ROLE = '@shared/organisationMember';

export const ADMINISTRATOR_ROLE = '@shared/organisationAdmin';

export const PUBLISHER_ROLE = '@shared/streamPublisher';

export interface RoleDefinition {
  id: string;
  label: string;
  description: string;
}

export const PERSON_ROLES: readonly RoleDefinition[] = [
  {
    id: MEMBER_ROLE,
    label: 'Member',
    description: 'See the organisation, its members, its stream topology and what its agents observe.'
  },
  {
    id: ADMINISTRATOR_ROLE,
    label: 'Administrator',
    description: 'Manage the organisation, its members, their profiles and its invitations, and its stream topology.'
  },
  {
    id: PUBLISHER_ROLE,
    label: 'Publisher',
    description:
      'Go live on the organisation’s streams from a browser, and read and replace the stream keys encoders publish them with. Administrators have it as part of their role.'
  }
];

/** The roles that follow from what something is, rather than being given to someone. */
export const FOLLOWING_ROLES: readonly RoleDefinition[] = [
  {
    id: '@shared/channelBroadcaster',
    label: 'Broadcaster',
    description:
      'Read the organisation’s stream keys and channel tokens, to send its outputs out. Administrators have it as part of their role, and the agent running an output holds it while it does.'
  },
  {
    id: '@shared/organisationDevice',
    label: 'Device',
    description:
      'Read the organisation’s devices and their public identities. Every agent, camera and browser in the organisation holds it, from when it is added until it is removed.'
  }
];

/** Whether the member holds the role. */
export function holds(member: ListedMember, roleId: string): boolean {
  return member.roles.some(role => role.id === roleId);
}

/** Whether the member is one of the organisation's administrators. */
export function isAdministrator(member: ListedMember): boolean {
  return holds(member, ADMINISTRATOR_ROLE);
}

/** Whether roles held include the right to go live: given on its own, or as part of being an administrator. */
export function mayPublish(roles: readonly HeldRole[]): boolean {
  return roles.some(role => role.id === PUBLISHER_ROLE || role.id === ADMINISTRATOR_ROLE);
}

/** The roles worth a badge beside a member: all they hold but Member, which everyone holds. */
export function badgeRoles(member: ListedMember): HeldRole[] {
  return member.roles.filter(role => role.id !== MEMBER_ROLE);
}

/** The roles members hold that are none of the ones described here, each once, so none goes unlisted. */
export function otherHeldRoles(members: readonly ListedMember[]): HeldRole[] {
  const described = new Set([...PERSON_ROLES, ...FOLLOWING_ROLES].map(role => role.id));
  const others = new Map<string, HeldRole>();
  for (const role of members.flatMap(member => member.roles)) {
    if (!described.has(role.id)) others.set(role.id, role);
  }
  return [...others.values()];
}

/** The name a member goes by, or a stand-in for one who has none. */
export function memberName(member: ListedMember): string {
  return member.displayName ?? 'Unnamed member';
}
