import type { FC } from 'react';
import { Navigate } from 'react-router';

/** The streams are listed with the cameras they come with: an old link to the list leads there. */
const StreamsRoute: FC = () => {
  return <Navigate to="../cameras" relative="path" replace />;
};

export default StreamsRoute;
