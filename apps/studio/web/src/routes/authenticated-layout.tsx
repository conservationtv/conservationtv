import type { FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Navigate, Outlet, useLocation } from 'react-router';

import { signInPath } from '@/lib/route-guards';
import { sessionQueryOptions } from '@/queries/session';

const AuthenticatedLayout: FC = () => {
  const location = useLocation();
  const sessionQuery = useSuspenseQuery(sessionQueryOptions());
  if (!sessionQuery.data) return <Navigate to={signInPath(location)} replace />;
  return <Outlet />;
};

export default AuthenticatedLayout;
