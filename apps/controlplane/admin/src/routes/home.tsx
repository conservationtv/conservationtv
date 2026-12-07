import type { FC } from 'react';
import { Navigate } from 'react-router';

const HomeRoute: FC = () => {
  return <Navigate to="relays" replace />;
};

export default HomeRoute;
