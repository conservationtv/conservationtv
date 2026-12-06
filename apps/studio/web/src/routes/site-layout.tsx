import type { FC } from 'react';
import { Outlet } from 'react-router';

import { AccountMenu, SiteNav } from '@/components/site/site-header';

/**
 * The public site's pages (the homepage and the docs) under one header, which stays mounted from page to page, so the
 * account menu doesn't fade in again on each one. The header lies over the top of the page rather than pushing it
 * down, so the homepage's sky can run up behind it; each page leaves room for it where it needs to, with
 * `--site-header-height`: the header's links are 2.25rem tall, with 1rem above and below, and 1.25rem once the
 * homepage's illustration is framed (from 100rem).
 */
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
