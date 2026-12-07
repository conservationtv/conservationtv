import { createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Affected } from '../health/status.ts';
import type { Mailer } from '../email/mailer.ts';
import type { AlertTarget } from './kinds.ts';

// Sending one alert to one destination's target (src/alerts/kinds.ts). Each kind says what it can: a Discord message is
// edited as its incident changes and once it resolves, so the channel holds one message per incident; a webhook is
// sent each event, signed, and left to match them up by the incident's ID; an email is sent when an incident opens and
// when it resolves, and not for the changes between.

/** What an alert is about: an incident's opening, a change to it, or its resolution. */
export type AlertEvent = 'opened' | 'updated' | 'resolved';

/** An incident as alerts describe it (`alert_incident`). */
export interface AlertIncident {
  id: string;
  subjectId: string;
  kind: string;
  name: string;
  networkId: string | null;
  state: 'open' | 'resolved';
  reasons: string[];
  affects: Affected[];
  revision: number;
  openedAt: Date;
  resolvedAt: Date | null;
}

export interface AlertOrganisation {
  id: string;
  name: string;
}

/** One alert to send. */
export interface Alert {
  event: AlertEvent;
  organisation: AlertOrganisation;
  incident: AlertIncident;
  /** The organisation in the studio. */
  link: string;
}

/** The destination a test alert is sent to, as it names it. */
export interface TestedDestination {
  id: string;
  name: string;
}

/** A check that a destination is reached, about nothing. */
export interface TestAlert {
  organisation: AlertOrganisation;
  destination: TestedDestination;
  link: string;
}

/**
 * What sending came to: `remoteId`, what a later alert about the same incident refers to (a Discord message's ID), or
 * `skipped` when the destination is sent nothing for this event.
 */
export type Sent = Delivered | 'skipped';

/** An alert that was delivered, and what it left there to refer to, if anything. */
export interface Delivered {
  remoteId: string | null;
}

/** A failure to send, and how soon to try again when the destination said. */
export class DeliveryFailure extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'DeliveryFailure';
  }
}

/** How long a destination has to answer. */
const TIMEOUT_MS = 10_000;

/** Who the alerts are from, as a Discord message or a webhook's user agent names it. */
const SENDER = 'conservation.tv';
const USER_AGENT = 'conservation.tv-alerts/1';

/** Send `alert` to `target`; `remoteId` is what the last alert about the incident left there, if anything. */
export async function sendAlert(target: AlertTarget, alert: Alert, remoteId: string | null, mail: Mailer) {
  switch (target.kind) {
    case 'webhook':
      return sendWebhook(target.url, target.signingSecret, {
        // The same on every try of one revision, so a receiver that got it already can tell.
        id: `msg_${alert.incident.id}_${alert.incident.revision}`,
        type: `incident.${alert.event}`,
        data: alertData(alert)
      });
    case 'discord':
      return sendDiscord(target.url, discordEmbed(alert), remoteId);
    case 'email':
      return sendEmail(target.recipients, alert, mail);
  }
}

/** Send a test alert to `target`. */
export async function sendTestAlert(target: AlertTarget, test: TestAlert, mail: Mailer): Promise<void> {
  switch (target.kind) {
    case 'webhook': {
      await sendWebhook(target.url, target.signingSecret, { id: `msg_${randomUUID()}`, type: 'test', data: test });
      return;
    }
    case 'discord':
      await sendDiscord(target.url, testEmbed(test), null);
      return;
    case 'email':
      await sendTestEmail(target.recipients, test, mail);
      return;
  }
}

// Webhooks: Standard Webhooks (https://www.standardwebhooks.com). The body is `{ type, timestamp, data }`; the headers
// carry a message ID, the time in seconds, and `v1,<base64 HMAC-SHA256>` of `<id>.<timestamp>.<body>` under the
// secret's bytes, so receivers can check it with any Standard Webhooks library.

/** An alert's `data`, as a webhook is sent it. */
function alertData({ organisation, incident, link }: Alert) {
  return {
    organisation,
    incident: {
      ...incident,
      openedAt: incident.openedAt.toISOString(),
      resolvedAt: incident.resolvedAt?.toISOString() ?? null
    },
    link
  };
}

/** What a webhook is sent as `data`: an incident's alert, or a test's. */
type WebhookData = ReturnType<typeof alertData> | TestAlert;

/** One webhook message: its ID, its type, and its data. */
interface WebhookMessage {
  id: string;
  type: string;
  data: WebhookData;
}

async function sendWebhook(url: string, secret: string, { id, type, data }: WebhookMessage): Promise<Sent> {
  const timestamp = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ type, timestamp: new Date(timestamp * 1000).toISOString(), data });
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
  const response = await post(url, 'POST', body, {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': `v1,${signature}`
  });
  await refuseFailure(response, 'The webhook');
  return { remoteId: null };
}

// Discord: a channel's webhook, `?wait=true` so the message's ID comes back, then that message edited in place
// (`PATCH …/messages/<id>`). A message deleted from the channel is sent again.

/** Discord's colours for an incident: Radix red and green, as the studio's status colours are. */
const FAILING_COLOUR = 0xe5484d;
const RESOLVED_COLOUR = 0x30a46c;
const TEST_COLOUR = 0x0090ff;

interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

interface DiscordEmbedFooter {
  text: string;
}

interface DiscordEmbed {
  title: string;
  description?: string;
  url: string;
  color: number;
  fields: DiscordEmbedField[];
  footer: DiscordEmbedFooter;
  timestamp: string;
}

/** What Discord answers a message sent with `?wait=true` with, as far as alerts read it: its ID, to edit it by. */
const DiscordMessageSchema = z.object({ id: z.string() });
export type DiscordMessage = z.output<typeof DiscordMessageSchema>;

/** Discord's own timestamp markup, shown in each reader's time zone: `<t:…:f>`, and how long ago, `<t:…:R>`. */
const discordTime = (date: Date) =>
  `<t:${Math.floor(date.getTime() / 1000)}:f> (<t:${Math.floor(date.getTime() / 1000)}:R>)`;

/** Text Discord keeps: at most `limit` characters. */
const clip = (text: string, limit: number) => (text.length <= limit ? text : `${text.slice(0, limit - 1)}…`);

/**
 * An incident's message: failing or resolved by its title and colour, why in its description, and what it affects,
 * when it opened and when it resolved as fields, each only when there is something to say.
 */
function discordEmbed({ organisation, incident, link }: Alert): DiscordEmbed {
  const resolved = incident.state === 'resolved';
  const subject = `${incident.kind} (${incident.name})`;
  const fields: DiscordEmbedField[] = [];
  if (incident.affects.length > 0)
    fields.push({ name: 'Affects', value: clip(incident.affects.map(describeAffected).join('\n'), 1024) });
  fields.push({ name: 'Failing since', value: discordTime(incident.openedAt), inline: true });
  if (incident.resolvedAt) fields.push({ name: 'Resolved', value: discordTime(incident.resolvedAt), inline: true });
  return {
    title: clip(resolved ? `Resolved: ${subject}` : `Failing: ${subject}`, 256),
    description: incident.reasons.length > 0 ? clip(incident.reasons.join('\n'), 4096) : undefined,
    url: link,
    color: resolved ? RESOLVED_COLOUR : FAILING_COLOUR,
    fields,
    footer: { text: clip(organisation.name, 2048) },
    timestamp: (incident.resolvedAt ?? incident.openedAt).toISOString()
  };
}

function testEmbed({ organisation, destination, link }: TestAlert): DiscordEmbed {
  return {
    title: 'A test alert',
    description: `This channel will be told when something ${organisation.name} runs starts failing, and again once it has recovered. Nothing is wrong: an administrator sent this to check ${destination.name} is reached.`,
    url: link,
    color: TEST_COLOUR,
    fields: [],
    footer: { text: clip(organisation.name, 2048) },
    timestamp: new Date().toISOString()
  };
}

async function sendDiscord(url: string, embed: DiscordEmbed, remoteId: string | null): Promise<Sent> {
  const message = JSON.stringify({ username: SENDER, embeds: [embed], allowed_mentions: { parse: [] } });
  if (remoteId !== null) {
    const edited = await post(`${url}/messages/${remoteId}`, 'PATCH', message);
    // The message was deleted from the channel: send it again, as a new one.
    if (edited.status !== 404) {
      await refuseFailure(edited, 'Discord');
      return { remoteId };
    }
  }
  const sent = await post(`${url}?wait=true`, 'POST', message);
  await refuseFailure(sent, 'Discord');
  // Without an ID to edit it by, the next alert about the incident is sent as a new message.
  const answer = DiscordMessageSchema.safeParse(await sent.json().catch(() => null));
  return { remoteId: answer.success ? answer.data.id : null };
}

// Email: through the studio's mailer (src/email/mailer.ts), one message to each address, so no recipient sees the
// others'. Only an incident's opening and its resolution are sent.

const describeAffected = (affected: Affected) => {
  const kind = { stream: 'Stream', show: 'Show', output: 'Output', channel: 'Channel' }[affected.kind];
  return `${kind} (${affected.name})`;
};

async function sendEmail(recipients: readonly string[], alert: Alert, mail: Mailer): Promise<Sent> {
  if (alert.event === 'updated') return 'skipped';
  const { organisation, incident, link } = alert;
  const state = alert.event;
  const subject = `${incident.kind} (${incident.name})`;
  const heading = state === 'resolved' ? `Resolved: ${subject}` : `Failing: ${subject}`;
  const failed = await mailEach(recipients, to =>
    mail({
      to,
      subject: `${organisation.name}: ${heading}`,
      body: async () => {
        const { IncidentAlertEmail } = await import('@conservationtv/email');
        return (
          <IncidentAlertEmail
            organisationName={organisation.name}
            subject={subject}
            state={state}
            reasons={incident.reasons}
            affects={incident.affects.map(describeAffected)}
            openedAt={incident.openedAt}
            resolvedAt={incident.resolvedAt ?? undefined}
            link={link}
          />
        );
      },
      log: { event: 'incident_alert', organisation: organisation.name, incident: incident.id, state }
    })
  );
  // Sent to some, it is delivered: trying again would send those the same email twice.
  if (failed === recipients.length) throw new DeliveryFailure('No address could be sent it');
  return { remoteId: null };
}

async function sendTestEmail(recipients: readonly string[], test: TestAlert, mail: Mailer): Promise<void> {
  const { organisation, link } = test;
  const failed = await mailEach(recipients, to =>
    mail({
      to,
      subject: `${organisation.name}: a test alert`,
      body: async () => {
        const { IncidentAlertEmail } = await import('@conservationtv/email');
        return (
          <IncidentAlertEmail
            organisationName={organisation.name}
            subject=""
            state="test"
            reasons={[]}
            affects={[]}
            openedAt={new Date()}
            link={link}
          />
        );
      },
      log: { event: 'incident_alert', organisation: organisation.name, state: 'test' }
    })
  );
  if (failed > 0)
    throw new DeliveryFailure(`${recipients.length - failed} of ${recipients.length} addresses were sent it`);
}

/** Send to each address on its own, whatever comes of the others. Answers how many couldn't be sent it. */
async function mailEach(recipients: readonly string[], send: (to: string) => Promise<void>): Promise<number> {
  const results = await Promise.allSettled(recipients.map(send));
  const failed = results.filter(result => result.status === 'rejected').length;
  if (failed > 0) console.warn(JSON.stringify({ event: 'alert_email_failed', failed, of: recipients.length }));
  return failed;
}

/** A JSON request to a destination, within the timeout; a network failure is a delivery failure. */
async function post(url: string, method: 'POST' | 'PATCH', body: string, headers: Record<string, string> = {}) {
  try {
    return await fetch(url, {
      method,
      body,
      headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT, ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (error) {
    // What is kept says only what happened, since every member reads it; where it went is the administrators'.
    console.warn(JSON.stringify({ event: 'alert_unreachable', host: new URL(url).host, cause: String(error) }));
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new DeliveryFailure(timedOut ? 'It did not answer in time' : 'It could not be reached');
  }
}

/** Throw unless the destination accepted it (any 2xx), with how long it asked to wait when it said. */
async function refuseFailure(response: Response, who: string): Promise<void> {
  if (response.ok) return;
  const retryAfter = Number(response.headers.get('Retry-After'));
  // What it said is logged, not kept: every member reads why a destination fails, and it may say anything.
  const detail = clip((await response.text().catch(() => '')).trim(), 500);
  console.warn(JSON.stringify({ event: 'alert_refused', who, status: response.status, detail }));
  const message = `${who} answered HTTP ${response.status}`;
  throw new DeliveryFailure(message, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined);
}
