import type { FC, ReactNode } from 'react';

import { useIsAdministrator, useMayPublish, useOrganisation } from '@/hooks/use-organisation';

interface PublishersOnlyProps {
  children: ReactNode;
}

/** What only those who may go live see (`streamPublisher`, which administrators hold): nothing for anyone else. */
export const PublishersOnly: FC<PublishersOnlyProps> = ({ children }) => {
  const mayPublish = useMayPublish();
  return mayPublish ? children : null;
};

interface AdministratorsOnlyProps {
  children: ReactNode;
}

/** What only the organisation's administrators see: nothing for anyone else. Waits on the organisations list. */
export const AdministratorsOnly: FC<AdministratorsOnlyProps> = ({ children }) => {
  const administrator = useIsAdministrator();
  return administrator ? children : null;
};

/** The organisation's name, for the app bar over its pages on a phone. Suspends until the organisation has loaded. */
export const OrganisationName: FC = () => {
  const organisation = useOrganisation();
  return organisation.name;
};
