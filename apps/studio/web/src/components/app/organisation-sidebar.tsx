import { Suspense, type FC, type ReactNode } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';
import {
  BroadcastIcon,
  BuildingsIcon,
  CaretUpDownIcon,
  ChatCircleTextIcon,
  CheckIcon,
  GearIcon,
  HardDrivesIcon,
  HouseIcon,
  JoystickIcon,
  MonitorPlayIcon,
  PlusIcon,
  RecordIcon,
  ScreencastIcon,
  VideoCameraIcon
} from '@phosphor-icons/react';
import { Link, NavLink, useLocation, useMatch, useResolvedPath } from 'react-router';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@conservationtv/ui/components/dropdown-menu';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator
} from '@conservationtv/ui/components/sidebar';
import { useSidebar } from '@conservationtv/ui/hooks/use-sidebar';

import { Permitted } from '@/components/app/organisation';
import { BrandLockup, BrandName } from '@conservationtv/ui/brand/brand-lockup';
import { BrandMark } from '@conservationtv/ui/brand/brand-mark';
import { useOrganisation, useOrganisationId } from '@/hooks/use-organisation';
import { usePagePrefetch } from '@/lib/page-prefetch';
import { accountAccessQueryOptions } from '@/queries/account';
import { organisationListQueryOptions } from '@/queries/organisations';

/**
 * An organisation's section navigation: what is on air, the cameras first; then, at the foot, what that runs on, as
 * one page, and the organisation itself. Beside the pages, a column; collapsed (the organisation layout collapses it on a tablet), its icons, opening
 * out over the page while pointed at; on a phone, where there's no room for it, a sheet the app bar's button slides
 * out, put away again as one of its pages is opened. Needs a SidebarProvider and the organisation layout above it.
 */
export const OrganisationSidebar: FC = () => {
  return (
    <Sidebar collapsible="peek" className="border-r border-border">
      <SidebarHeader className="gap-1.5 px-2 pt-2 pb-0">
        <SidebarBrand />
        <SidebarSeparator />
      </SidebarHeader>
      <SidebarContent className="pt-1">
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarNavItem to="." end>
                <HouseIcon />
                <span>Overview</span>
              </SidebarNavItem>
              {/* Only for those who may go live: it waits on what the account may do, alone. */}
              <Suspense fallback={null}>
                <Permitted to={['streamKeys.create']}>
                  <SidebarNavItem to="live">
                    <RecordIcon />
                    <span>Go live</span>
                  </SidebarNavItem>
                </Permitted>
              </Suspense>
              <SidebarNavItem to="controls">
                <JoystickIcon />
                <span>Controls</span>
              </SidebarNavItem>
              <SidebarNavItem to="cameras" also={['streams']}>
                <VideoCameraIcon />
                <span>Cameras</span>
              </SidebarNavItem>
              <SidebarNavItem to="shows">
                <MonitorPlayIcon />
                <span>Shows</span>
              </SidebarNavItem>
              <SidebarNavItem to="outputs">
                <ScreencastIcon />
                <span>Outputs</span>
              </SidebarNavItem>
              <SidebarNavItem to="channels">
                <BroadcastIcon />
                <span>Channels</span>
              </SidebarNavItem>
              <SidebarNavItem to="chat-commands">
                <ChatCircleTextIcon />
                <span>Chat commands</span>
              </SidebarNavItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          {/* What it all runs on, as one page: its tabs are the lists that were each a page here. */}
          <SidebarNavItem to="agents" also={['gateways', 'publishers', 'devices', 'networks']}>
            <HardDrivesIcon />
            <span>Infrastructure</span>
          </SidebarNavItem>
          <SidebarNavItem to="settings">
            <GearIcon />
            <span>Organisation settings</span>
          </SidebarNavItem>
          <SidebarMenuItem>
            {/* Only this item waits on the organisation; the rest of the sidebar is already there. */}
            <Suspense fallback={<OrganisationSwitcherPlaceholder />}>
              <OrganisationSwitcher />
            </Suspense>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
};

/**
 * The sidebar's masthead: the brand's mark and its name, as the public site sets them, above a hairline. Branding
 * only, not a link. Collapsed to its icons, the mark alone, sized to the column. Collapsing and peeking, the mark
 * eases between its sizes in step with the column's width, and the name fades and is clipped rather than cut short,
 * so nothing jumps as the column opens and closes.
 */
const SidebarBrand: FC = () => {
  return (
    <BrandLockup className="h-9 overflow-hidden px-1.5 text-sidebar-foreground transition-[padding] duration-200 ease-out group-data-[collapsible=icon]:px-0">
      {/* Sized by width alone (the height follows the logo's proportions), so the change between the two eases. */}
      <BrandMark className="h-auto w-[3.625rem] shrink-0 transition-[width] duration-200 ease-out group-data-[collapsible=icon]:w-8" />
      <BrandName className="text-base whitespace-nowrap transition-opacity duration-200 ease-out group-data-[collapsible=icon]:opacity-0" />
    </BrandLockup>
  );
};

interface SidebarNavItemProps {
  /** Relative to the organisation: `streams`, or `.` for its overview. */
  to: string;
  /** Current only on exactly this path, not on the pages beneath it. */
  end?: boolean;
  /** Other pages of the organisation it is also current on: those it leads to that have addresses of their own. */
  also?: string[];
  /** An icon, then the label in a span. */
  children: ReactNode;
}

/**
 * A sidebar entry for one of the organisation's pages, current while that page or one beneath it is open. Following
 * it puts the phone's sheet away, for the page to have the screen. Pointing at it or focusing it starts reading the
 * page's code and data (page-prefetch.ts), so it usually opens whole.
 */
const SidebarNavItem: FC<SidebarNavItemProps> = ({ to, end = false, also = [], children }) => {
  const sidebar = useSidebar();
  const path = useResolvedPath(to);
  const match = useMatch({ path: path.pathname, end });
  const organisation = useResolvedPath('.');
  const location = useLocation();
  const elsewhere = also.some(page => {
    const under = `${organisation.pathname.replace(/\/$/, '')}/${page}`;
    return location.pathname === under || location.pathname.startsWith(`${under}/`);
  });
  const prefetch = usePagePrefetch(to);
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={match !== null || elsewhere}
        render={
          <NavLink
            to={to}
            end={end}
            prefetch="intent"
            onPointerEnter={prefetch}
            onFocus={prefetch}
            onClick={() => sidebar.setOpenMobile(false)}
          />
        }
      >
        {children}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
};

/** The switcher's button while the organisation loads: its icons, without the name, taking no presses. */
const OrganisationSwitcherPlaceholder: FC = () => {
  return (
    <SidebarMenuButton aria-hidden="true" inert>
      <BuildingsIcon />
      <CaretUpDownIcon className="ml-auto" />
    </SidebarMenuButton>
  );
};

/**
 * The organisation the sidebar is in, by name, opening the account's other organisations and, for those who may, a way to start one.
 * Suspends until the organisation and the list have loaded.
 */
const OrganisationSwitcher: FC = () => {
  const sidebar = useSidebar();
  const organisationId = useOrganisationId();
  const organisation = useOrganisation();
  const [organisationsQuery, accessQuery] = useSuspenseQueries({
    queries: [organisationListQueryOptions(), accountAccessQueryOptions()]
  });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<SidebarMenuButton />}>
        <BuildingsIcon />
        <span className="truncate font-medium">{organisation.name}</span>
        <CaretUpDownIcon className="ml-auto" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="min-w-52">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Organisations</DropdownMenuLabel>
          {organisationsQuery.data.map(listed => (
            <DropdownMenuItem
              key={listed.id}
              render={<Link to={`/organisations/${listed.id}`} />}
              onClick={() => sidebar.setOpenMobile(false)}
            >
              <BuildingsIcon />
              <span className="truncate">{listed.name}</span>
              {listed.id === organisationId && <CheckIcon className="ml-auto" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        {accessQuery.data.createOrganisations && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem render={<Link to="/organisations/new" />} onClick={() => sidebar.setOpenMobile(false)}>
                <PlusIcon />
                New organisation
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
