import type { FC, ReactNode } from 'react';

import { useMayPublish, useOrganisation } from '@/hooks/use-organisation';

interface PublishersOnlyProps {
  children: ReactNode;
}

/** What only those who may go live see (`streamPublisher`, which administrators hold): nothing for anyone else. */
export const PublishersOnly: FC<PublishersOnlyProps> = ({ children }) => {
  const mayPublish = useMayPublish();
  return mayPublish ? children : null;
};

/** The organisation's name, for the app bar over its pages on a phone. Suspends until the organisation has loaded. */
export const OrganisationName: FC = () => {
  const organisation = useOrganisation();
  return organisation.name;
};
