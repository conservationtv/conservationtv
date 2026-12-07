import { randomBytes } from 'node:crypto';
import { z } from 'zod';

// Where an organisation's alerts go (src/alerts/watch.ts): each destination is one of these kinds, and reaches its
// target, kept encrypted and read by administrators alone (`alert_destination_target`). A webhook is sent signed JSON
// (Standard Webhooks) for each incident's opening, change and resolution; a Discord channel's webhook a message for each
// incident, edited as it changes and once it resolves; an email destination an email when an incident opens and when it
// resolves.

export const ALERT_DESTINATION_KINDS = ['webhook', 'discord', 'email'] as const;
export type AlertDestinationKind = (typeof ALERT_DESTINATION_KINDS)[number];

/** How many addresses an email destination may send to. */
export const MAX_ALERT_RECIPIENTS = 10;

const HttpsUrlSchema = z
  .url({ protocol: /^https$/u, hostname: z.regexes.domain })
  .max(2048)
  .describe('An https URL on a public domain name.');
export type HttpsUrl = z.output<typeof HttpsUrlSchema>;

/** A Discord channel's webhook URL, as Discord's channel settings copy it. */
const DiscordWebhookUrlSchema = z
  .url()
  .regex(
    /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/u,
    'a Discord webhook URL: https://discord.com/api/webhooks/…'
  )
  .describe("The channel's webhook URL, from its Integrations settings in Discord.");
export type DiscordWebhookUrl = z.output<typeof DiscordWebhookUrlSchema>;

/** Standard Webhooks' secret: `whsec_` and the key's bytes in base64. */
const SigningSecretSchema = z.string().regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/u);
export type SigningSecret = z.output<typeof SigningSecretSchema>;

/** A webhook's target: where it posts, and the secret it signs with. */
export const WebhookTargetSchema = z.strictObject({
  kind: z.literal('webhook'),
  url: HttpsUrlSchema,
  signingSecret: SigningSecretSchema.describe(
    'The secret every delivery is signed with (Standard Webhooks: `webhook-signature` over `webhook-id`, `webhook-timestamp` and the body). Made by the API.'
  )
});
export type WebhookTarget = z.output<typeof WebhookTargetSchema>;
export const DiscordTargetSchema = z.strictObject({ kind: z.literal('discord'), url: DiscordWebhookUrlSchema });
export type DiscordTarget = z.output<typeof DiscordTargetSchema>;
export const EmailTargetSchema = z.strictObject({
  kind: z.literal('email'),
  recipients: z
    .array(z.email().max(254))
    .min(1)
    .max(MAX_ALERT_RECIPIENTS)
    .describe(`The addresses alerts are sent to: at most ${MAX_ALERT_RECIPIENTS}.`)
});
export type EmailTarget = z.output<typeof EmailTargetSchema>;

/** A destination's target, as it is kept. */
export const AlertTargetSchema = z.discriminatedUnion('kind', [
  WebhookTargetSchema,
  DiscordTargetSchema,
  EmailTargetSchema
]);
export type AlertTarget = z.output<typeof AlertTargetSchema>;

/** A target as an administrator gives it: a webhook's signing secret is made by the API, never given. */
export const AlertTargetInputSchema = z.discriminatedUnion('kind', [
  WebhookTargetSchema.omit({ signingSecret: true }),
  DiscordTargetSchema,
  EmailTargetSchema
]);
export type AlertTargetInput = z.output<typeof AlertTargetInputSchema>;

/** A new Standard Webhooks signing secret: 24 random bytes. */
export function newSigningSecret(): string {
  return `whsec_${randomBytes(24).toString('base64')}`;
}

/**
 * The target to keep for `input`: a webhook keeps the secret it already has when its URL changes, or is given a new
 * one, so changing where it posts never means changing how receivers check it.
 */
export function targetOf(input: AlertTargetInput, previous: AlertTarget | undefined): AlertTarget {
  if (input.kind !== 'webhook') return input;
  const signingSecret = previous?.kind === 'webhook' ? previous.signingSecret : newSigningSecret();
  return { ...input, signingSecret };
}
