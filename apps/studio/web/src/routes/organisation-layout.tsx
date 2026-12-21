import { Suspense, type FC } from 'react';
import { usePrefetchQuery } from '@tanstack/react-query';
import { Outlet } from 'react-router';
import { ScrollArea } from '@conservationtv/ui/components/scroll-area';
import { SidebarProvider } from '@conservationtv/ui/components/sidebar';
import { useMediaQuery } from '@conservationtv/ui/hooks/use-media-query';

import type { Route } from './+types/organisation-layout';
import { AppBar, AppBarAccount, AppBarHome, AppBarSidebarTrigger, AppBarTitle } from '@/components/app/app-bar';
import { OrganisationName } from '@/components/app/organisation';
import { OrganisationSidebar } from '@/components/app/organisation-sidebar';
import { PageEnter } from '@/components/app/page-enter';
import { PageLoading } from '@/components/common/page-loading';
import { OrganisationContext } from '@/hooks/use-organisation';
import { useOutletKey } from '@/hooks/use-outlet-key';
import { accessQueryOptions } from '@/queries/access';
import { organisationQueryOptions } from '@/queries/organisations';
import { useControllerFollow } from '@/hooks/use-controller-follow';

/**
 * Wide enough for the sidebar's full column beside a page (80rem, where the page keeps a desktop's room). Narrower, on
 * a tablet or a small laptop, it collapses to its icons and opens out over the page while pointed at.
 */
const WIDE_QUERY = '(min-width: 80rem)';

/**
 * An organisation's section sidebar beside its pages, and the organisation everything under it is in
 * (`useOrganisationId`, `useOrganisation`). Its pages are reached from the sidebar or the overview's signal map, each
 * rising into place as it arrives. The organisation starts loading here but isn't waited on: the sidebar and pages
 * render straight away, and only what reads the organisation suspends, under its own boundary. Below 80rem the sidebar
 * collapses to its icons (WIDE_QUERY); on a phone it is a sheet instead, slid out from the bar above the page, which
 * names the organisation, opening its overview.
 */
const OrganisationLayout: FC<Route.ComponentProps> = ({ params }) => {
  usePrefetchQuery(organisationQueryOptions(params.organisationId));
  // What the signed-in account may do here, read once so every permission check below is a lookup (usePermissionCheck).
  usePrefetchQuery(accessQueryOptions(params.organisationId));
  // Whatever page is open asks again for what it reads of the organisation the moment its controller says it changed.
  useControllerFollow(params.organisationId);
  const wide = useMediaQuery(WIDE_QUERY);
  const pageKey = useOutletKey('routes/organisation-layout');
  return (
    <OrganisationContext value={params.organisationId}>
      {/* The provider's wrapper is the row itself, sized to the pane rather than the viewport: on a phone, a column of
          the bar over the page, the sidebar being a sheet. */}
      <SidebarProvider
        open={wide}
        className="min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:flex-row"
        style={{ '--sidebar-width': '13rem' }}
      >
        <AppBar>
          <AppBarSidebarTrigger />
          <AppBarHome />
          <AppBarTitle to={`/organisations/${params.organisationId}`}>
            <Suspense fallback={null}>
              <OrganisationName />
            </Suspense>
          </AppBarTitle>
          <AppBarAccount />
        </AppBar>
        <OrganisationSidebar />
        <ScrollArea role="region" aria-label="Page content" className="min-h-0 min-w-0 flex-1 overflow-hidden">
          {/* The sidebar stays while a page's code loads; each page shows its own frame while its data loads
              (PageLoading). */}
          <Suspense fallback={<PageLoading className="py-24" />}>
            {/* Keyed by the page, so each page rises into place once as it arrives, and not again while it stays. */}
            <PageEnter key={pageKey}>
              <Outlet />
            </PageEnter>
          </Suspense>
        </ScrollArea>
      </SidebarProvider>
    </OrganisationContext>
  );
};

export default OrganisationLayout;
