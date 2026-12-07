import { Suspense, type FC } from 'react';
import { Outlet } from 'react-router';
import { ContentComponents } from '@conservationtv/content/runtime';

import { PageLoading } from '@/components/common/page-loading';
import { docParts } from '@/components/docs/doc-parts';

const DocsLayout: FC = () => {
  return (
    <ContentComponents components={docParts}>
      <div className="min-h-svh bg-background pt-(--site-header-height) bg-linear-to-b from-custom-canvas-top to-background bg-size-[100%_28rem] bg-no-repeat dark:bg-transparent dark:bg-none">
        <Suspense fallback={<PageLoading className="py-24" />}>
          <Outlet />
        </Suspense>
      </div>
    </ContentComponents>
  );
};

export default DocsLayout;
