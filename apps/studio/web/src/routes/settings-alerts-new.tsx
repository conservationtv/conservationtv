import type { FC } from 'react';

import type { Route } from './+types/settings-alerts-new';
import { AddAlertDestinationDialog } from '@/components/alerts/alert-destination-dialogs';

export const meta: Route.MetaFunction = () => [{ title: 'Add an alert destination · conservation.tv studio' }];

/**
 * Adding an alert destination, as a dialog over the alerts settings at `settings/alerts/new`, closing back to them
 * once it is made.
 */
const SettingsAlertsNewRoute: FC = () => {
  return <AddAlertDestinationDialog />;
};

export default SettingsAlertsNewRoute;
