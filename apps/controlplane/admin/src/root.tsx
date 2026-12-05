import { Suspense, type FC, type ReactNode } from 'react';
import { isRouteErrorResponse, Links, Meta, Outlet, Scripts, ScrollRestoration } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { Spinner } from '@conservationtv/ui/components/spinner';
import { TooltipProvider } from '@conservationtv/ui/components/tooltip';

import '@conservationtv/ui/globals.css';
import type { Route } from './+types/root';
import { ApiError } from '@/components/api-error';
import { queryClient } from '@/lib/query-client';

export const meta: Route.MetaFunction = () => [{ title: 'Gatekeeper admin' }];

/**
 * Runs in <head> before the first paint: the system's light or dark appearance, as the `light`/`dark` class the shared
 * styles read. There is no choosing here, unlike the studio.
 */
const themeScript = `(() => {
  const theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.classList.add(theme);
  document.documentElement.style.colorScheme = theme;
})();`;

export interface LayoutProps {
  children: ReactNode;
}

/** The document. It is rendered at build time into index.html, so it must not read browser-only state. */
export const Layout: FC<LayoutProps> = ({ children }) => {
  return (
    // The pre-paint script sets the theme class before React hydrates, so the attributes are expected to differ.
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <meta name="robots" content="noindex" />
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        <Meta />
        <Links />
      </head>
      <body className="min-h-svh bg-linear-to-b from-custom-canvas-top to-custom-canvas-bottom">
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
};

const App: FC = () => {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        {/* Pages suspend while their queries load; a part wanting its own placeholder sets a boundary inside. */}
        <Suspense fallback={<HydrateFallback />}>
          <Outlet />
        </Suspense>
      </TooltipProvider>
    </QueryClientProvider>
  );
};

export default App;

/** index.html, which the gatekeeper Worker answers every admin page with, until the app has loaded. */
export const HydrateFallback: FC = () => {
  return (
    <main className="flex min-h-svh items-center justify-center bg-linear-to-b from-custom-canvas-top to-custom-canvas-bottom">
      <Spinner className="size-6 text-muted-foreground" />
    </main>
  );
};

export const ErrorBoundary: FC<Route.ErrorBoundaryProps> = ({ error }) => {
  const failure = isRouteErrorResponse(error)
    ? new Error(`${error.status} ${error.statusText}`)
    : error instanceof Error
      ? error
      : new Error('Unexpected error');
  return (
    <main className="mx-auto w-full max-w-lg px-6 py-16">
      <ApiError error={failure} />
    </main>
  );
};
