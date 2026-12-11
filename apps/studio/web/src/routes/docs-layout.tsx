import { Suspense, type FC } from 'react';
import { Outlet } from 'react-router';
import { ContentComponents } from '@conservationtv/content/runtime';

import { PageLoading } from '@/components/common/page-loading';
import { docParts } from '@/components/docs/doc-parts';

/**
 * The documents' pages (apps/studio/docs): public, like the homepage, and pre-rendered at build time. Under the
 * site's header (site-layout.tsx), with the components every document is rendered with.
 */
const DocsLayout: FC = () => {
  return (
    <ContentComponents components={docParts}>
      {/* Lighter than the app's canvas, for long reading: nearly white, with the canvas's warmth as a faint wash at
          the top. Dark, the app's own canvas is already right for it. */}
      <div className="min-h-svh bg-background pt-(--site-header-height) bg-linear-to-b from-custom-canvas-top to-background bg-size-[100%_28rem] bg-no-repeat dark:bg-transparent dark:bg-none">
        <Suspense fallback={<PageLoading className="py-24" />}>
          <Outlet />
        </Suspense>
      </div>
    </ContentComponents>
  );
};

export default DocsLayout;
