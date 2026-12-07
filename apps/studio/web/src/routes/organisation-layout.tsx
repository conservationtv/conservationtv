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
import { organisationQueryOptions } from '@/queries/organisations';

const WIDE_QUERY = '(min-width: 80rem)';

const OrganisationLayout: FC<Route.ComponentProps> = ({ params }) => {
  usePrefetchQuery(organisationQueryOptions(params.organisationId));
  const wide = useMediaQuery(WIDE_QUERY);
  const pageKey = useOutletKey('routes/organisation-layout');
  return (
    <OrganisationContext value={params.organisationId}>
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
          <Suspense fallback={<PageLoading className="py-24" />}>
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
