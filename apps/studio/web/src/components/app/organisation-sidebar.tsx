import { Suspense, type FC, type ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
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

import { PublishersOnly } from '@/components/app/organisation';
import { BrandLockup, BrandName } from '@/components/brand/brand-lockup';
import { BrandMark } from '@/components/brand/brand-mark';
import { useOrganisation, useOrganisationId } from '@/hooks/use-organisation';
import { usePagePrefetch } from '@/lib/page-prefetch';
import { organisationListQueryOptions } from '@/queries/organisations';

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
              <Suspense fallback={null}>
                <PublishersOnly>
                  <SidebarNavItem to="live">
                    <RecordIcon />
                    <span>Go live</span>
                  </SidebarNavItem>
                </PublishersOnly>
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
          <SidebarNavItem to="agents" also={['gateways', 'publishers', 'devices', 'networks']}>
            <HardDrivesIcon />
            <span>Infrastructure</span>
          </SidebarNavItem>
          <SidebarNavItem to="settings">
            <GearIcon />
            <span>Organisation settings</span>
          </SidebarNavItem>
          <SidebarMenuItem>
            <Suspense fallback={<OrganisationSwitcherPlaceholder />}>
              <OrganisationSwitcher />
            </Suspense>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
};

const SidebarBrand: FC = () => {
  return (
    <BrandLockup className="h-9 overflow-hidden px-1.5 text-sidebar-foreground transition-[padding] duration-200 ease-out group-data-[collapsible=icon]:px-0">
      <BrandMark className="h-auto w-[3.625rem] shrink-0 transition-[width] duration-200 ease-out group-data-[collapsible=icon]:w-8" />
      <BrandName className="text-base whitespace-nowrap transition-opacity duration-200 ease-out group-data-[collapsible=icon]:opacity-0" />
    </BrandLockup>
  );
};

interface SidebarNavItemProps {
  to: string;
  end?: boolean;
  also?: string[];
  children: ReactNode;
}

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

const OrganisationSwitcherPlaceholder: FC = () => {
  return (
    <SidebarMenuButton aria-hidden="true" inert>
      <BuildingsIcon />
      <CaretUpDownIcon className="ml-auto" />
    </SidebarMenuButton>
  );
};

const OrganisationSwitcher: FC = () => {
  const sidebar = useSidebar();
  const organisationId = useOrganisationId();
  const organisation = useOrganisation();
  const organisationsQuery = useSuspenseQuery(organisationListQueryOptions());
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
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem render={<Link to="/organisations/new" />} onClick={() => sidebar.setOpenMobile(false)}>
            <PlusIcon />
            New organisation
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
