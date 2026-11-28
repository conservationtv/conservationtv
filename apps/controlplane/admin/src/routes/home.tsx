import type { FC } from 'react';
import { Navigate } from 'react-router';

/** /admin/ itself opens on the relays: what most visits come to check. */
const HomeRoute: FC = () => {
  return <Navigate to="relays" replace />;
};

export default HomeRoute;
