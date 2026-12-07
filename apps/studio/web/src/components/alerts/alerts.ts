import type { DestinationGetOutput, Network } from '@conservationtv/studio-sdk';
import type { Icon } from '@phosphor-icons/react';
import { DiscordLogoIcon, EnvelopeSimpleIcon, WebhooksLogoIcon } from '@phosphor-icons/react';

import type { AlertDestinationSettingsInput } from '@/forms/schemas';
import type { AlertDestination, AlertIncident } from '@/queries/alerts';

// What the alerts settings show of destinations and incidents, in the page's words.

type AlertDestinationKind = AlertDestination['kind'];

/** How a kind of destination is shown. */
interface AlertDestinationKindDetails {
  label: string;
  icon: Icon;
  description: string;
}

/** Each kind of destination: what it is called, how it is shown, and what it is sent. */
export const ALERT_DESTINATION_KIND_DETAILS = {
  webhook: {
    label: 'Webhook',
    icon: WebhooksLogoIcon,
    description: 'Signed JSON, posted when an incident opens, changes and resolves.'
  },
  discord: {
    label: 'Discord',
    icon: DiscordLogoIcon,
    description: 'A message in a channel for each incident, edited as it changes and once it resolves.'
  },
  email: {
    label: 'Email',
    icon: EnvelopeSimpleIcon,
    description: 'An email when an incident opens, and another when it resolves.'
  }
} as const satisfies Record<AlertDestinationKind, AlertDestinationKindDetails>;

/** What a new destination's form starts from: a webhook, for every network. */
export const NEW_ALERT_DESTINATION: AlertDestinationSettingsInput = {
  name: '',
  kind: 'webhook',
  url: '',
  recipients: '',
  everyNetwork: true,
  networkIds: []
};

/** A stored destination, with where it reaches, as its form starts from it. */
export function alertDestinationInputOf(destination: DestinationGetOutput): AlertDestinationSettingsInput {
  const { target } = destination;
  return {
    name: destination.name,
    kind: destination.kind,
    url: target && target.kind !== 'email' ? target.url : '',
    recipients: target?.kind === 'email' ? target.recipients.join(', ') : '',
    everyNetwork: destination.networkIds === null,
    networkIds: destination.networkIds ?? []
  };
}

/** The networks a destination is narrowed to, by name, or that it is for every network. */
export function alertNetworksWordsOf(networkIds: string[] | null, networks: Network[]): string {
  if (networkIds === null) return 'Every network';
  const names = networks.filter(network => networkIds.includes(network.id)).map(network => network.name);
  return names.length > 0 ? names.join(', ') : 'No network';
}

/** What an incident is about, as alerts name it: `Agent (Barn agent)`. */
export function incidentTitleOf(incident: AlertIncident): string {
  return `${incident.kind} (${incident.name})`;
}
