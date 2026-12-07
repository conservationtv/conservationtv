import type { FC } from 'react';

import { EmailButton, EmailDetail, EmailDetails, EmailHeading, EmailText } from '../components/content.tsx';
import { EmailMessage, EmailFooter, EmailHeader, EmailLayout } from '../components/layout.tsx';
import { formatMoment } from '../format.ts';

export interface IncidentAlertEmailProps {
  organisationName: string;
  /** What is failing, in a word or two and whose it is: `Camera (Tortoise cam)`. */
  subject: string;
  /**
   * `opened` when it started failing; `resolved` once it has been well again for a while; `test` when an administrator
   * checks that the destination is reached, which is about nothing.
   */
  state: 'opened' | 'resolved' | 'test';
  /** Why it is failing, as its state's findings say: kept from while it was failing once it has resolved. */
  reasons: string[];
  /** What its failing takes down with it, by name: `Show (Morning watch)`. */
  affects: string[];
  openedAt: Date;
  resolvedAt?: Date;
  /** The organisation's status in the studio. */
  link: string;
}

/**
 * An alert about one of an organisation's incidents: something it asks for that has been failing for a while (src/alerts
 * in the studio API), or that has since recovered. Sent to the addresses an email alert destination names.
 */
export const IncidentAlertEmail: FC<IncidentAlertEmailProps> = ({
  organisationName,
  subject,
  state,
  reasons,
  affects,
  openedAt,
  resolvedAt,
  link
}) => {
  if (state === 'test')
    return (
      <EmailLayout preview={`${organisationName}: a test alert`}>
        <EmailHeader />
        <EmailMessage>
          <EmailHeading>A test alert</EmailHeading>
          <EmailText>
            This address will be told when something {organisationName} runs starts failing on conservation.tv, and
            again once it has recovered. Nothing is wrong: an administrator sent this to check the address is reached.
          </EmailText>
          <EmailButton href={link}>Open the studio</EmailButton>
        </EmailMessage>
        <EmailFooter>
          You're receiving this because an administrator of {organisationName} added this address to its alerts.
        </EmailFooter>
      </EmailLayout>
    );
  const resolved = state === 'resolved';
  const heading = resolved ? `Resolved: ${subject}` : `Failing: ${subject}`;
  return (
    <EmailLayout preview={`${organisationName}: ${heading}`}>
      <EmailHeader />
      <EmailMessage>
        <EmailHeading>{heading}</EmailHeading>
        <EmailText>
          {resolved ? (
            <>
              <strong>{subject}</strong> in {organisationName} is working again.
            </>
          ) : (
            <>
              <strong>{subject}</strong> in {organisationName} is failing.
            </>
          )}
        </EmailText>
        <EmailDetails>
          {reasons.length > 0 ? <EmailDetail label={resolved ? 'Was' : 'Why'}>{reasons.join('; ')}</EmailDetail> : null}
          {affects.length > 0 ? <EmailDetail label="Affects">{affects.join(', ')}</EmailDetail> : null}
          <EmailDetail label="Since">{formatMoment(openedAt)}</EmailDetail>
          {resolvedAt ? <EmailDetail label="Resolved">{formatMoment(resolvedAt)}</EmailDetail> : null}
        </EmailDetails>
        <EmailButton href={link}>Open the studio</EmailButton>
      </EmailMessage>
      <EmailFooter>
        You're receiving this because an administrator of {organisationName} added this address to its alerts.
      </EmailFooter>
    </EmailLayout>
  );
};

const preview: IncidentAlertEmailProps = {
  organisationName: 'Simulo Sanctuary',
  subject: 'Camera (Tortoise cam)',
  state: 'opened',
  reasons: ['Stopped reporting: last heard from at 2026-12-06T09:41:12.000Z'],
  affects: ['Stream (Tortoise cam)', 'Show (Morning watch)'],
  openedAt: new Date('2026-12-06T09:42:00Z'),
  link: 'https://studio.conservation.tv/organisations/7f3c2a9e'
};

export default Object.assign(IncidentAlertEmail, { PreviewProps: preview });
