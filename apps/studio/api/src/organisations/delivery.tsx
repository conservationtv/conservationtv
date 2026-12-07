import type { Mailer } from '../email/mailer.ts';

export interface InvitationMessage {
  email: string;
  organisationName: string;
  invitedBy: string | undefined;
  link: string;
  expiresAt: Date;
}
export type InvitationDelivery = (message: InvitationMessage) => Promise<void>;

export function invitationDelivery(mail: Mailer): InvitationDelivery {
  return async ({ email, organisationName, invitedBy, link, expiresAt }) => {
    await mail({
      to: email,
      subject: `Join ${organisationName} on conservation.tv`,
      body: async () => {
        const { OrganisationInvitationEmail } = await import('@conservationtv/email');
        return (
          <OrganisationInvitationEmail
            organisationName={organisationName}
            invitedBy={invitedBy}
            link={link}
            expiresAt={expiresAt}
          />
        );
      },
      log: { event: 'organisation_invitation', organisation: organisationName, link }
    });
  };
}
