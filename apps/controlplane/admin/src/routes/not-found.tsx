import type { FC } from 'react';
import { Link } from 'react-router';

import type { Route } from './+types/not-found';
import { Page, PageDescription, PageHeader, PageHeading, PageTitle } from '@/components/page';

export const meta: Route.MetaFunction = () => [{ title: 'Not found · Gatekeeper admin' }];

/** Any other path beneath /admin/: the Worker answers it with the app, which has no page there. */
const NotFoundRoute: FC = () => {
  return (
    <Page>
      <PageHeader>
        <PageHeading>
          <PageTitle>Not found</PageTitle>
          <PageDescription>
            There’s no admin page here.{' '}
            <Link to="/relays" className="text-foreground underline underline-offset-2">
              See the relays
            </Link>
            .
          </PageDescription>
        </PageHeading>
      </PageHeader>
    </Page>
  );
};

export default NotFoundRoute;
