import { Suspense, type FC } from 'react';
import { Outlet } from 'react-router';

import type { Route } from './+types/settings-layout';
import { BackLink, Page, PageDescription, PageHeader, PageHeading, PageTitle } from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import { SettingsTab, SettingsTabs } from '@/components/settings/settings-tabs';

export const meta: Route.MetaFunction = () => [{ title: 'Organisation settings · conservation.tv studio' }];

/**
 * The organisation's own settings, under one title and a line of tabs: General, Members, Roles and Alerts. Each tab is
 * a page of its own, rendered below the tabs; the title and tabs stay while a tab's data loads.
 */
const SettingsLayoutRoute: FC = () => {
  return (
    <Page>
      <BackLink to="..">Overview</BackLink>
      <PageHeader>
        <PageHeading>
          <PageTitle>Organisation settings</PageTitle>
          <PageDescription>
            The organisation itself, the people in it, what each of them may do, and who hears when something fails.
          </PageDescription>
        </PageHeading>
      </PageHeader>
      <SettingsTabs>
        <SettingsTab to="">General</SettingsTab>
        <SettingsTab to="members">Members</SettingsTab>
        <SettingsTab to="roles">Roles</SettingsTab>
        <SettingsTab to="alerts">Alerts</SettingsTab>
      </SettingsTabs>
      <Suspense fallback={<PageLoading />}>
        <Outlet />
      </Suspense>
    </Page>
  );
};

export default SettingsLayoutRoute;
