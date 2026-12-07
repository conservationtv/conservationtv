import { Suspense, type FC } from 'react';
import { Outlet } from 'react-router';
import { ScrollArea } from '@conservationtv/ui/components/scroll-area';

import { AppBar, AppBarAccount, AppBarHome } from '@/components/app/app-bar';
import { PageLoading } from '@/components/common/page-loading';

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
