import type { FC } from 'react';
import { Navigate } from 'react-router';

const NotFoundRoute: FC = () => {
  return <Navigate to="/" replace />;
};

export default NotFoundRoute;
