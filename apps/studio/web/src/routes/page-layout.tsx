import { Suspense, type FC } from 'react';
import { Outlet } from 'react-router';
import { ScrollArea } from '@conservationtv/ui/components/scroll-area';

import { AppBar, AppBarAccount, AppBarHome } from '@/components/app/app-bar';
import { PageLoading } from '@/components/common/page-loading';

/**
 * The app's pane as one scrolling page, for the pages that aren't in an organisation (the account, starting an
 * organisation): what the organisation layout gives its pages, without a sidebar. On a phone, the bar over it.
 */
const PageLayout: FC = () => {
  return (
    <>
      <AppBar>
        <AppBarHome />
        <AppBarAccount />
      </AppBar>
      <ScrollArea role="region" aria-label="Page content" className="min-h-0 min-w-0 flex-1 overflow-hidden">
        <Suspense fallback={<PageLoading className="py-24" />}>
          <Outlet />
        </Suspense>
      </ScrollArea>
    </>
  );
};

export default PageLayout;
