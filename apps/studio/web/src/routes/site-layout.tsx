import type { FC } from 'react';
import { Outlet } from 'react-router';

import { AccountMenu, SiteNav } from '@/components/site/site-header';

const SiteLayout: FC = () => {
  return (
    <div className="relative [--site-header-height:4.25rem] min-[100rem]:[--site-header-height:4.75rem]">
      <header className="absolute inset-x-0 top-0 z-30">
        <div className="mx-auto flex h-(--site-header-height) max-w-400 items-center justify-between px-4">
          <SiteNav />
          <AccountMenu />
        </div>
      </header>
      <Outlet />
    </div>
  );
};

export default SiteLayout;
