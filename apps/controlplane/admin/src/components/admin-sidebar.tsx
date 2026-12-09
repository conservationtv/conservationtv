import { Suspense, type FC, type ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import {
  BuildingsIcon,
  ChartBarIcon,
  GaugeIcon,
  KeyIcon,
  PlugsConnectedIcon,
  ShareNetworkIcon,
  ShieldCheckIcon,
  TicketIcon,
  UserCircleIcon
} from '@phosphor-icons/react';
import { NavLink, useMatch, useResolvedPath } from 'react-router';
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem
} from '@conservationtv/ui/components/sidebar';
import { useSidebar } from '@conservationtv/ui/hooks/use-sidebar';

import { identityQueryOptions } from '@/queries/identity';

/**
 * The admin UI's navigation, under who is signed in: what is live first, then who may use the control plane and how much. Beside the pages, a
 * column; on a phone, a sheet the bar over the page slides out, put away again as one of its pages is opened.
 */
export const AdminSidebar: FC = () => {
  return (
    <Sidebar collapsible="peek" className="border-r border-border">
      <SidebarHeader>
        <div className="flex items-center gap-2 px-2 pt-1">
          <ShieldCheckIcon className="size-4 text-custom-text-secondary" aria-hidden="true" />
          <span className="text-custom-13 font-medium">Gatekeeper admin</span>
        </div>
        <Suspense fallback={null}>
          <AdminIdentity />
        </Suspense>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Live</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarNavItem to="relays">
                <GaugeIcon />
                <span>Relays</span>
              </SidebarNavItem>
              <SidebarNavItem to="sessions">
                <PlugsConnectedIcon />
                <span>Sessions</span>
              </SidebarNavItem>
              <SidebarNavItem to="iroh">
                <ShareNetworkIcon />
                <span>Iroh relays</span>
              </SidebarNavItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        <SidebarGroup>
          <SidebarGroupLabel>Access</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarNavItem to="consumers">
                <KeyIcon />
                <span>Consumers</span>
              </SidebarNavItem>
              <SidebarNavItem to="grants">
                <TicketIcon />
                <span>Grants</span>
              </SidebarNavItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        <SidebarGroup>
          <SidebarGroupLabel>Tenants</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarNavItem to="usage">
                <ChartBarIcon />
                <span>Usage</span>
              </SidebarNavItem>
              <SidebarNavItem to="quotas">
                <BuildingsIcon />
                <span>Quotas</span>
              </SidebarNavItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
    </Sidebar>
  );
};

interface SidebarNavItemProps {
  /** Relative to /admin/: `relays`. */
  to: string;
  /** An icon, then the label in a span. */
  children: ReactNode;
}

/** A sidebar entry for one of the pages, current while it is open. Following it puts the phone's sheet away. */
const SidebarNavItem: FC<SidebarNavItemProps> = ({ to, children }) => {
  const sidebar = useSidebar();
  const path = useResolvedPath(to);
  const match = useMatch({ path: path.pathname, end: false });
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={match !== null}
        render={<NavLink to={to} onClick={() => sidebar.setOpenMobile(false)} />}
      >
        {children}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
};

/** Who Cloudflare Access admitted this browser as, and how. Suspends until it is known. */
export const AdminIdentity: FC = () => {
  const identityQuery = useSuspenseQuery(identityQueryOptions());
  const { identity, kind } = identityQuery.data;
  return (
    <div className="flex min-w-0 items-center gap-2 px-2 py-1.5 text-custom-12" title={`${identity} (${kind})`}>
      <UserCircleIcon className="size-4 shrink-0 text-custom-text-secondary" aria-hidden="true" />
      <span className="min-w-0 truncate">{identity}</span>
      {kind !== 'user' && <span className="shrink-0 text-custom-text-secondary">{kind}</span>}
    </div>
  );
};
