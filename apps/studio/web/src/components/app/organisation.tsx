import type { FC, ReactNode } from 'react';

import { useOrganisation } from '@/hooks/use-organisation';
import { usePermissionCheck, type Permissions } from '@/hooks/use-permission-check';

interface PermittedProps {
  /** What the signed-in account must hold, every one of them, for the children to show. */
  to: Permissions;
  children: ReactNode;
}

/**
 * What only those who may do something see: nothing for anyone else. `<Permitted to={['cameras.create',
 * 'devices.create']}>` around what adds a camera, say, with the permissions the operation it leads to requires.
 * Suspends until what the account may do has loaded, which the organisation layout starts as it opens.
 */
export const Permitted: FC<PermittedProps> = ({ to, children }) => {
  const permitted = usePermissionCheck(...to);
  return permitted ? children : null;
};

/** The organisation's name, for the app bar over its pages on a phone. Suspends until the organisation has loaded. */
export const OrganisationName: FC = () => {
  const organisation = useOrganisation();
  return organisation.name;
};
