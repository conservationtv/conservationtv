import type { StandardGroup } from '@conservationtv/chat';
import type { ChatCommand } from '@conservationtv/studio-sdk';

import type { ChatAudience, ChatCommandSettingsInput, StandardChatCommandSettingsInput } from '@/forms/schemas';
import type { StandardChatCommand } from '@/queries/chat-commands';
import { formatDuration } from '@/lib/format';

interface ChatAudienceDetails {
  audience: ChatAudience;
  label: string;
}

export const CHAT_AUDIENCES = [
  { audience: 'everyone', label: 'Everyone' },
  { audience: 'subscriber', label: 'Subscribers and above' },
  { audience: 'vip', label: 'VIPs and above' },
  { audience: 'moderator', label: 'Moderators and the broadcaster' },
  { audience: 'broadcaster', label: 'The broadcaster only' }
] as const satisfies readonly ChatAudienceDetails[];

export function chatAudienceLabelOf(audience: ChatAudience): string {
  return CHAT_AUDIENCES.find(candidate => candidate.audience === audience)?.label ?? audience;
}

export function chatCooldownWordsOf(seconds: number): string {
  return seconds === 0 ? 'No rest between uses' : `Rests ${formatDuration(seconds)} after each use`;
}

interface StandardGroupDetails {
  group: StandardGroup;
  title: string;
  description: string;
}

/** The groups the standard commands are listed in, in order. */
export const STANDARD_CHAT_GROUPS = [
  {
    group: 'camera',
    title: 'Camera',
    description:
      'Each names a camera first: its name, one of its aliases, or its position in the lineup of the show the output follows (1 is the largest slot). They rest per camera, so moving one camera never holds up another.'
  },
  {
    group: 'layout',
    title: 'Layout',
    description: 'For the show the output follows: which cameras are where. They rest per show.'
  },
  {
    group: 'audio',
    title: 'Audio',
    description: 'For the show the output follows: each camera’s sound, and the mix. They rest per show.'
  }
] as const satisfies readonly StandardGroupDetails[];

export const NEW_CHAT_COMMAND: ChatCommandSettingsInput = {
  name: '',
  audience: 'everyone',
  cooldownSeconds: '30',
  text: ''
};

export function chatCommandInputOf(command: ChatCommand): ChatCommandSettingsInput {
  return {
    name: command.name,
    audience: command.audience,
    cooldownSeconds: String(command.cooldownSeconds),
    text: command.action.text
  };
}

export function standardChatCommandInputOf(command: StandardChatCommand): StandardChatCommandSettingsInput {
  return { audience: command.audience, cooldownSeconds: String(command.cooldownSeconds) };
}
