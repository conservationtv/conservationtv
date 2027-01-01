import type { FC } from 'react';
import { Navigate, useLocation } from 'react-router';

import { withConnectorPath } from '@/lib/connector-path';

/** Connectors were called agents, and were under `agents`: an old link, or the desktop app's, leads to the same page. */
const AgentsMovedRoute: FC = () => {
  const location = useLocation();
  return <Navigate to={{ ...location, pathname: withConnectorPath(location.pathname) }} replace />;
};

export default AgentsMovedRoute;
