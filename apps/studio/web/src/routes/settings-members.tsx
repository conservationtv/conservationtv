import { useState, type FC, type ReactNode } from 'react';
import { useSuspenseQueries, useSuspenseQuery } from '@tanstack/react-query';
import { Link, Outlet } from 'react-router';
import { EnvelopeSimpleIcon, PlusIcon } from '@phosphor-icons/react';
import type { GetOrganisationsByIdInvitationsResponse } from '@conservationtv/studio-sdk';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger
} from '@conservationtv/ui/components/alert-dialog';
import { Badge } from '@conservationtv/ui/components/badge';
import { Button } from '@conservationtv/ui/components/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@conservationtv/ui/components/empty';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemGroup,
  ItemTitle
} from '@conservationtv/ui/components/item';

import { FormError } from '@/components/common/form-error';
import { Section, SectionDescription, SectionHeader, SectionHeading, SectionTitle } from '@/components/common/page';
import {
  badgeRoles,
  holds,
  isAdministrator,
  memberName,
  PUBLISHER_ROLE,
  type ListedMember
} from '@/components/settings/roles';
import { useDialog } from '@/hooks/use-dialog';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import { formatDate, formatRelative } from '@/lib/format';
import { accountQueryOptions } from '@/queries/account';
import {
  memberListQueryOptions,
  organisationInvitationListQueryOptions,
  useCancelInvitation,
  useGrantAdmin,
  useGrantPublisher,
  useRemoveMember,
  useRevokeAdmin,
  useRevokePublisher
} from '@/queries/members';

/** One of the organisation's invitations, open or expired. */
type OrganisationInvitation = GetOrganisationsByIdInvitationsResponse['invitations'][number];

/**
 * The organisation's members: the name each goes by here, their roles, and when they joined. Those who may grant roles
 * make and unmake administrators and publishers, those who may remove members do, and below the directory those who
 * may read invitations see them; the invitation list is theirs alone, so it loads only for them.
 */
const SettingsMembersRoute: FC = () => {
  const organisationId = useOrganisationId();
  const canReadInvitations = usePermissionCheck('organisationInvitations.read');
  const [membersQuery, accountQuery] = useSuspenseQueries({
    queries: [memberListQueryOptions(organisationId), accountQueryOptions()]
  });
  const members = membersQuery.data;
  return (
    <>
      <Section>
        <SectionHeader>
          <SectionHeading>
            <SectionTitle>Members</SectionTitle>
            <SectionDescription>
              Everyone in the organisation, by the name they go by here. Their email addresses stay private.
            </SectionDescription>
          </SectionHeading>
        </SectionHeader>
        <ItemGroup className="gap-2">
          {members.map(member => (
            <MemberRow key={member.userId} member={member} own={member.userId === accountQuery.data.id} />
          ))}
        </ItemGroup>
      </Section>
      {canReadInvitations && <InvitationsSection members={members} />}
      {/* A dialog routed over the page: inviting someone, at `invite`. */}
      <Outlet />
    </>
  );
};

export default SettingsMembersRoute;

interface MemberRowProps {
  member: ListedMember;
  /** Whether this is the signed-in account. */
  own: boolean;
}

/** A member: their name, their roles and when they joined, and what the signed-in account may change about them. */
const MemberRow: FC<MemberRowProps> = ({ member, own }) => {
  return (
    <Item variant="outline">
      <ItemContent>
        <ItemTitle>
          {memberName(member)}
          {own && <Badge variant="secondary">You</Badge>}
          {badgeRoles(member).map(role => (
            <Badge key={role.id} variant="outline">
              {role.label}
            </Badge>
          ))}
        </ItemTitle>
        <ItemDescription>Joined {formatDate(member.joinedAt)}</ItemDescription>
      </ItemContent>
      <MemberActions member={member} own={own} />
    </Item>
  );
};

/**
 * What may be changed about the member: their roles, for those who may grant them, and removing them, for those who
 * may remove members. The signed-in account leaves from the General tab instead. Nothing for anyone who may do neither.
 */
const MemberActions: FC<MemberRowProps> = ({ member, own }) => {
  const canGrant = usePermissionCheck('organisationMemberships.grant');
  const canRemove = usePermissionCheck('organisationMemberships.remove');
  const removable = canRemove && !own;
  if (canGrant) {
    return <RoleActions member={member}>{removable && <RemoveMemberDialog member={member} />}</RoleActions>;
  }
  if (!removable) return null;
  return (
    <ItemActions>
      <RemoveMemberDialog member={member} />
    </ItemActions>
  );
};

interface RoleActionsProps {
  member: ListedMember;
  /** More to do with the member, set after the roles. */
  children?: ReactNode;
}

/**
 * Making the member an administrator or no longer one, and letting a member who isn't one go live or no longer. The
 * API refuses to lose the last administrator, and its reason shows under the row.
 */
const RoleActions: FC<RoleActionsProps> = ({ member, children }) => {
  const organisationId = useOrganisationId();
  const grant = useGrantAdmin(organisationId);
  const revoke = useRevokeAdmin(organisationId);
  const grantPublisher = useGrantPublisher(organisationId);
  const revokePublisher = useRevokePublisher(organisationId);
  const administers = isAdministrator(member);
  const publishes = holds(member, PUBLISHER_ROLE);
  const error = grant.error ?? revoke.error ?? grantPublisher.error ?? revokePublisher.error;
  return (
    <>
      <ItemActions>
        {/* An administrator goes live as part of their role, so only someone who isn't one is let or stopped. */}
        {!administers &&
          (publishes ? (
            <Button
              variant="ghost"
              size="sm"
              loading={revokePublisher.isPending}
              onClick={() => {
                grantPublisher.reset();
                revokePublisher.mutate(member.userId);
              }}
            >
              Stop going live
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              loading={grantPublisher.isPending}
              onClick={() => {
                revokePublisher.reset();
                grantPublisher.mutate(member.userId);
              }}
            >
              Let go live
            </Button>
          ))}
        {administers ? (
          <Button
            variant="ghost"
            size="sm"
            loading={revoke.isPending}
            onClick={() => {
              grant.reset();
              revoke.mutate(member.userId);
            }}
          >
            Remove administrator
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            loading={grant.isPending}
            onClick={() => {
              revoke.reset();
              grant.mutate(member.userId);
            }}
          >
            Make administrator
          </Button>
        )}
        {children}
      </ItemActions>
      {error && (
        <ItemFooter>
          <FormError error={error} />
        </ItemFooter>
      )}
    </>
  );
};

interface MemberDialogProps {
  member: ListedMember;
}

/** Removes the member once confirmed. */
const RemoveMemberDialog: FC<MemberDialogProps> = ({ member }) => {
  const organisationId = useOrganisationId();
  const remove = useRemoveMember(organisationId);
  const dialog = useDialog(remove);
  const name = memberName(member);
  return (
    <AlertDialog {...dialog.props}>
      <AlertDialogTrigger render={<Button variant="ghost" size="sm" />}>Remove</AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {name}?</AlertDialogTitle>
          <AlertDialogDescription>
            They lose access to the organisation straight away. To come back, they’ll need a new invitation.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <FormError error={remove.error} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            loading={remove.isPending}
            onClick={() => dialog.mutate(member.userId)}
          >
            Remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

interface InvitationsSectionProps {
  /** The members, to name who sent each invitation. */
  members: ListedMember[];
}

/**
 * The organisation's invitations, open and expired, and inviting someone new, for those who may read them: inviting
 * only for those who may invite.
 */
const InvitationsSection: FC<InvitationsSectionProps> = ({ members }) => {
  const organisationId = useOrganisationId();
  const canInvite = usePermissionCheck('organisationInvitations.create');
  const invitationsQuery = useSuspenseQuery(organisationInvitationListQueryOptions(organisationId));
  const invitations = invitationsQuery.data;
  return (
    <Section>
      <SectionHeader>
        <SectionHeading>
          <SectionTitle>Invitations</SectionTitle>
          <SectionDescription>
            Each is a link to join, open for 14 days, which whoever signs in with it can accept. The studio doesn’t send
            email yet: links are written to the API server’s log, for whoever runs it to pass on.
          </SectionDescription>
        </SectionHeading>
        {canInvite && (
          <Button nativeButton={false} render={<Link to="invite" />}>
            <PlusIcon />
            Invite
          </Button>
        )}
      </SectionHeader>
      {invitations.length > 0 ? (
        <ItemGroup className="gap-2">
          {invitations.map(invitation => (
            <InvitationRow
              key={invitation.id}
              invitation={invitation}
              sender={members.find(member => member.userId === invitation.invitedBy)}
            />
          ))}
        </ItemGroup>
      ) : (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <EnvelopeSimpleIcon />
            </EmptyMedia>
            <EmptyTitle>No open invitations</EmptyTitle>
            <EmptyDescription>Invite someone by their email address to add them to the organisation.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </Section>
  );
};

interface InvitationRowProps {
  invitation: OrganisationInvitation;
  /** The member who sent it, while they are still one. */
  sender: ListedMember | undefined;
}

/** An invitation: who it is to, who sent it and when, when it expires or did, and withdrawing it, for those who may. */
const InvitationRow: FC<InvitationRowProps> = ({ invitation, sender }) => {
  const organisationId = useOrganisationId();
  const canCancel = usePermissionCheck('organisationInvitations.cancel');
  const cancel = useCancelInvitation(organisationId);
  // When the row was first shown: what it says about expiry holds still while it stays on screen.
  const [now] = useState(Date.now);
  const expired = Date.parse(invitation.expiresAt) <= now;
  return (
    <Item variant="outline">
      <ItemContent>
        <ItemTitle>
          {invitation.email ?? 'An existing account'}
          {expired && <Badge variant="outline">Expired</Badge>}
        </ItemTitle>
        <ItemDescription>
          Sent {formatDate(invitation.createdAt)}
          {sender && ` by ${memberName(sender)}`} · {expired ? 'Expired' : 'Expires'}{' '}
          {formatRelative(invitation.expiresAt, now)}
        </ItemDescription>
      </ItemContent>
      {canCancel && (
        <ItemActions>
          <Button variant="ghost" size="sm" loading={cancel.isPending} onClick={() => cancel.mutate(invitation.id)}>
            {expired ? 'Remove' : 'Cancel'}
          </Button>
        </ItemActions>
      )}
      {cancel.error && (
        <ItemFooter>
          <FormError error={cancel.error} />
        </ItemFooter>
      )}
    </Item>
  );
};
