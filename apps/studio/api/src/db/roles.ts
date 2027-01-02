import { role } from '@conservationtv/umbrella';

// Shared roles are stored by name in grants, so treat these names like column names.

/** Granted to each account at its own `user` scope when it is created. Never grant it at the global scope. */
export const self = role('self', {
  label: 'Account owner',
  description: 'Read and edit your own account, and everything that belongs to it.',
  assignableScopes: ['user']
});

/**
 * The operators of the whole service, granted at the global scope by trusted code only: nothing grants it on
 * sign-up or invitation. Reaches only the tables that opt in.
 */
export const globalAdmin = role('globalAdmin', {
  label: 'Global administrator',
  description: 'Operate the service: create organisations, and delete any.',
  assignableScopes: ['global']
});

/** Granted at an organisation to every member: the organisation and its member directory. */
export const organisationMember = role('organisationMember', {
  label: 'Member',
  description: 'See the organisation, its members, its stream topology and what its agents observe.',
  assignableScopes: ['organisation']
});

/**
 * Granted at its organisation to every device when it is created, and revoked when it is deleted
 * (src/services/devices.ts). A device principal reads its organisation's devices, for an iroh allowlist of
 * their public IDs. What else a device may do comes with the `device` roles on the resources it serves: watching
 * streams (`streams.watch`) and previewing outputs (`outputs.preview`).
 */
export const organisationDevice = role('organisationDevice', {
  label: 'Device',
  description: "Read the organisation's devices and their public identities.",
  assignableScopes: ['organisation']
});

/** Granted alongside `organisationMember` to the people who run an organisation. */
export const organisationAdmin = role('organisationAdmin', {
  label: 'Administrator',
  description: 'Manage the organisation, its members, their profiles and its invitations, and its stream topology.',
  assignableScopes: ['organisation']
});

/**
 * Who may use the organisation's channel credentials (src/db/schemas/channels.ts): read stream keys and OAuth tokens,
 * and keep refreshed tokens. Included in `organisationAdmin`, and granted explicitly to the agent that sends the
 * organisation's outputs, for as long as it does (src/services/outputs.ts); no one else ever reads a stream key.
 */
export const channelBroadcaster = role('channelBroadcaster', {
  label: 'Broadcaster',
  description: "Read the organisation's stream keys and channel tokens, to send its broadcast out.",
  assignableScopes: ['organisation']
});

/**
 * Who may go live (docs/shows.md, Going live): publish the organisation's pushed streams from a browser, and read,
 * replace and remove the keys encoders publish them with (src/db/schemas/publishing.ts). Included in
 * `organisationAdmin`, and granted on its own to members an administrator chooses (`organisations.members.
 * grantPublisher`). No device holds it: the agents that admit an encoder are told only a digest of its key.
 */
export const streamPublisher = role('streamPublisher', {
  label: 'Publisher',
  description:
    "Go live on the organisation's streams from a browser, and read and replace their encoders' stream keys.",
  assignableScopes: ['organisation']
});
