import type { FC } from 'react';
import { Navigate } from 'react-router';

const StreamsRoute: FC = () => {
  return <Navigate to="../cameras" relative="path" replace />;
};

export default StreamsRoute;
