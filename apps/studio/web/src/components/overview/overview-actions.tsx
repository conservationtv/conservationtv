import { Suspense, type FC, type ReactNode } from 'react';
import {
  BroadcastIcon,
  CaretDownIcon,
  CloudIcon,
  HardDrivesIcon,
  MonitorPlayIcon,
  PlusIcon,
  RecordIcon,
  ScreencastIcon,
  TwitchLogoIcon,
  UserPlusIcon,
  VideoCameraIcon,
  VideoIcon
} from '@phosphor-icons/react';
import { Link } from 'react-router';
import { Button } from '@conservationtv/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@conservationtv/ui/components/dropdown-menu';

import { Permitted } from '@/components/app/organisation';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import { useConnectTwitch } from '@/queries/channels';

// The overview's header actions: the ways to what the signal map can't show — going live, and making something new.
// The organisation's settings are in its sidebar. Each is relative to the organisation, and placed in the
// overview's PageActions:
//
//   <PageActions>
//     <OverviewGoLive />
//     <OverviewNew />
//   </PageActions>

/** Going live from this browser: only for those who may. Waits on what the account may do, alone. */
export const OverviewGoLive: FC = () => {
  return (
    <Suspense fallback={null}>
      <Permitted to={['streamKeys.create']}>
        <Button variant="outline" nativeButton={false} render={<Link to="live" />}>
          <RecordIcon />
          Go live
        </Button>
      </Permitted>
    </Suspense>
  );
};

/**
 * Making anything new, in a menu: everyone may add a channel, and anything else is offered to those who may make it.
 * Each item opens the
 * dialog that adds it, routed over its list, so closing it leaves that list open. Connecting Twitch leaves for Twitch
 * instead, and comes back to the channels.
 */
export const OverviewNew: FC = () => {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button />}>
        <PlusIcon />
        New
        <CaretDownIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        {/* Only the channels are anyone's to add; the rest wait on what the account may do, as their list pages do. */}
        <Suspense fallback={null}>
          <DropdownMenuGroup>
            <DropdownMenuLabel>On air</DropdownMenuLabel>
            <Permitted to={['cameras.create', 'devices.create']}>
              <NewItem to="cameras/new" icon={<VideoCameraIcon />}>
                Camera
              </NewItem>
            </Permitted>
            <Permitted to={['streams.create', 'exposures.create']}>
              <NewItem to="streams/new" icon={<VideoIcon />}>
                Published stream
              </NewItem>
            </Permitted>
            <Permitted to={['shows.create']}>
              <NewItem to="shows/new" icon={<MonitorPlayIcon />}>
                Show
              </NewItem>
            </Permitted>
            <Permitted to={['outputs.create']}>
              <NewItem to="outputs/new" icon={<ScreencastIcon />}>
                Output
              </NewItem>
            </Permitted>
            <ConnectTwitchItem />
            <NewItem to="channels/rtmp/new" icon={<BroadcastIcon />}>
              RTMP destination
            </NewItem>
          </DropdownMenuGroup>
          <NewInfrastructure />
          <Permitted to={['organisationInvitations.create']}>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <NewItem to="settings/members/invite" icon={<UserPlusIcon />}>
                Invite a member
              </NewItem>
            </DropdownMenuGroup>
          </Permitted>
        </Suspense>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

/** Adding an agent or a gateway, each for those who may, under a heading that shows only with either beneath it. */
const NewInfrastructure: FC = () => {
  const canCreateAgents = usePermissionCheck('agents.create', 'devices.create');
  const canCreateGateways = usePermissionCheck('gateways.create');
  if (!canCreateAgents && !canCreateGateways) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuLabel>Infrastructure</DropdownMenuLabel>
        {canCreateAgents && (
          <NewItem to="connectors/new" icon={<HardDrivesIcon />}>
            Connector
          </NewItem>
        )}
        {canCreateGateways && (
          <NewItem to="gateways/new" icon={<CloudIcon />}>
            Gateway
          </NewItem>
        )}
      </DropdownMenuGroup>
    </>
  );
};

interface NewItemProps {
  /** Where its dialog is, relative to the organisation. */
  to: string;
  icon: ReactNode;
  children: ReactNode;
}

const NewItem: FC<NewItemProps> = ({ to, icon, children }) => {
  return (
    <DropdownMenuItem render={<Link to={to} />}>
      {icon}
      {children}
    </DropdownMenuItem>
  );
};

/**
 * Connecting a Twitch channel: leaves for Twitch to approve it, which returns to the channels page with the outcome.
 * The menu stays open until it leaves, so a failure to start is said where it was pressed.
 */
const ConnectTwitchItem: FC = () => {
  const organisationId = useOrganisationId();
  const connect = useConnectTwitch(organisationId);
  return (
    <DropdownMenuItem disabled={connect.isPending} closeOnClick={false} onClick={() => connect.mutate()}>
      <TwitchLogoIcon />
      {connect.isError ? 'Twitch couldn’t be reached: try again' : 'Twitch channel'}
    </DropdownMenuItem>
  );
};
