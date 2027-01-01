import { Suspense, type FC } from 'react';
import { Outlet } from 'react-router';

import type { Route } from './+types/infrastructure-layout';
import { BackLink, Page } from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import { SettingsTab, SettingsTabs } from '@/components/settings/settings-tabs';

export const meta: Route.MetaFunction = () => [{ title: 'Infrastructure · conservation.tv studio' }];

/**
 * What the organisation's cameras and broadcasts run on, as one page with a line of tabs: the agents on site, the
 * gateways streams are read from, who publishes, every device, and last the networks, which most organisations have
 * one of and never change. Each tab is a page of its own, at the address it always had, rendered below the tabs,
 * which stay while a tab's data loads.
 */
const InfrastructureLayoutRoute: FC = () => {
  return (
    <Page>
      <BackLink to=".">Overview</BackLink>
      <SettingsTabs layout="routes/infrastructure-layout">
        <SettingsTab to="connectors">Connectors</SettingsTab>
        <SettingsTab to="gateways">Gateways</SettingsTab>
        <SettingsTab to="publishers">Publishers</SettingsTab>
        <SettingsTab to="devices">Devices</SettingsTab>
        <SettingsTab to="networks">Networks</SettingsTab>
      </SettingsTabs>
      <Suspense fallback={<PageLoading />}>
        <Outlet />
      </Suspense>
    </Page>
  );
};

export default InfrastructureLayoutRoute;
