import { Suspense, type FC } from 'react';
import { Outlet } from 'react-router';

import type { Route } from './+types/infrastructure-layout';
import { BackLink, Page } from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import { SettingsTab, SettingsTabs } from '@/components/settings/settings-tabs';

export const meta: Route.MetaFunction = () => [{ title: 'Infrastructure · conservation.tv studio' }];

const InfrastructureLayoutRoute: FC = () => {
  return (
    <Page>
      <BackLink to=".">Overview</BackLink>
      <SettingsTabs layout="routes/infrastructure-layout">
        <SettingsTab to="agents">Agents</SettingsTab>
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
