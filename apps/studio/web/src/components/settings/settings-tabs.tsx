import type { FC, ReactNode } from 'react';
import { NavLink, useLocation, useMatches, useResolvedPath } from 'react-router';
import { Tabs } from '@conservationtv/ui/components/tabs';

import { PageTabsBar, PageTabsList, PageTabsTrigger } from '@/components/common/page-tabs';

export interface SettingsTabsProps {
  /** The layout route the tabs are rendered by, as its file is named: the page under it is the current tab. */
  layout?: string;
  children: ReactNode;
}

/**
 * A layout route's pages as tabs, in a line under the page's title, with the tab for the current page underlined:
 * the settings pages', unless another layout is named.
 */
export const SettingsTabs: FC<SettingsTabsProps> = ({ layout: layoutId = 'routes/settings-layout', children }) => {
  const location = useLocation();
  const matches = useMatches();
  const layout = matches.findIndex(match => match.id === layoutId);
  const page = matches[layout + 1]?.pathname ?? location.pathname;
  return (
    <Tabs value={withoutTrailingSlash(page)}>
      <PageTabsBar>
        <PageTabsList>{children}</PageTabsList>
      </PageTabsBar>
    </Tabs>
  );
};

export interface SettingsTabProps {
  to: string;
  children: ReactNode;
}

export const SettingsTab: FC<SettingsTabProps> = ({ to, children }) => {
  const path = useResolvedPath(to);
  return (
    <PageTabsTrigger value={withoutTrailingSlash(path.pathname)} nativeButton={false} render={<NavLink to={to} end />}>
      {children}
    </PageTabsTrigger>
  );
};

/** `/a/b/` and `/a/b` are the same page. */
function withoutTrailingSlash(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname;
}
