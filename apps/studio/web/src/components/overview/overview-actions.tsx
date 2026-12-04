import { Suspense, type FC, type ReactNode } from 'react';
import {
  BroadcastIcon,
  CaretDownIcon,
  CloudIcon,
  HardDrivesIcon,
  MonitorPlayIcon,
  NetworkIcon,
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

import { AdministratorsOnly, PublishersOnly } from '@/components/app/organisation';
import { useOrganisationId } from '@/hooks/use-organisation';
import { useConnectTwitch } from '@/queries/channels';

// The overview's header actions: the ways to what the signal map can't show — going live, and making something new.
// The organisation's settings are in its sidebar. Each is relative to the organisation, and placed in the
// overview's PageActions:
//
//   <PageActions>
//     <OverviewGoLive />
//     <OverviewNew />
//   </PageActions>

/** Going live from this browser: only for those who may. Waits on the organisations list, alone. */
export const OverviewGoLive: FC = () => {
  return (
    <Suspense fallback={null}>
      <PublishersOnly>
        <Button variant="outline" nativeButton={false} render={<Link to="live" />}>
          <RecordIcon />
          Go live
        </Button>
      </PublishersOnly>
    </Suspense>
  );
};

/**
 * Making anything new, in a menu: everyone may add a channel, and administrators anything else. Each item opens the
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
        {/* Only the channels are anyone's to add; the rest wait on the organisations list, as their list pages do. */}
        <Suspense fallback={null}>
          <DropdownMenuGroup>
            <DropdownMenuLabel>On air</DropdownMenuLabel>
            <AdministratorsOnly>
              <NewItem to="streams/new" icon={<VideoIcon />}>
                Stream
              </NewItem>
              <NewItem to="shows/new" icon={<MonitorPlayIcon />}>
                Show
              </NewItem>
              <NewItem to="outputs/new" icon={<ScreencastIcon />}>
                Output
              </NewItem>
            </AdministratorsOnly>
            <ConnectTwitchItem />
            <NewItem to="channels/rtmp/new" icon={<BroadcastIcon />}>
              RTMP destination
            </NewItem>
          </DropdownMenuGroup>
          <AdministratorsOnly>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Infrastructure</DropdownMenuLabel>
              <NewItem to="networks/new" icon={<NetworkIcon />}>
                Network
              </NewItem>
              <NewItem to="agents/new" icon={<HardDrivesIcon />}>
                Agent
              </NewItem>
              <NewItem to="cameras/new" icon={<VideoCameraIcon />}>
                Camera
              </NewItem>
              <NewItem to="gateways/new" icon={<CloudIcon />}>
                Gateway
              </NewItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <NewItem to="settings/members/invite" icon={<UserPlusIcon />}>
                Invite a member
              </NewItem>
            </DropdownMenuGroup>
          </AdministratorsOnly>
        </Suspense>
      </DropdownMenuContent>
    </DropdownMenu>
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
