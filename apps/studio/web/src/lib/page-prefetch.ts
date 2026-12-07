import { useContext, type ContextType } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  matchRoutes,
  useHref,
  UNSAFE_DataRouterContext,
  UNSAFE_FrameworkContext,
  type Params,
  type To
} from 'react-router';

// Reading a page's data before it is opened, on the way to it: pointing at or focusing a link that leads there. Each
// page says what it reads as it opens in its route module's `handle`, beside the queries themselves:
//
//   export const handle = {
//     prefetch: ({ queryClient, params }) => {
//       void queryClient.prefetchQuery(networkListQueryOptions(params.organisationId));
//     }
//   } satisfies RouteHandle<Route.ComponentProps['params']>;
//
// A link finds those the way the router would: matching its href against the route tree, for every route on the way
// (layouts too) with its params, then reading each route's module, which `prefetch="intent"` loads at the same moment.
// The pages still read the same queries as they render, so this only gives them a head start: by the time the link is
// pressed the page usually has its data, and opens whole rather than behind its loading spinner.
//
// The route tree and the route modules come from React Router's UNSAFE_ contexts, outside its semver promise: an
// upgrade that changes them breaks prefetching here, alone, and the pages still load as they would without it.

/** What a page's prefetch is given: the query client, and the params of the route it is declared on. */
export interface PagePrefetchContext<TParams> {
  queryClient: QueryClient;
  params: TParams;
}

/** A route module's `handle` as its route declares it, for a page that reads data as it opens: its own params typed. */
export interface RouteHandle<TParams> {
  /** Starts the page's opening reads, without waiting on them: each a `queryClient.prefetchQuery`. */
  prefetch: (context: PagePrefetchContext<TParams>) => void;
}

type FrameworkContextValue = NonNullable<ContextType<typeof UNSAFE_FrameworkContext>>;

interface RouteModule {
  handle?: unknown;
}

const PageHandleSchema = z.object({
  prefetch: z.custom<RouteHandle<Params>['prefetch']>(value => value instanceof Function)
});

type PageHandle = z.output<typeof PageHandleSchema>;

/**
 * Starts reading what the page at `to` opens on, for a link's pointer and focus: the prefetch of each route on the
 * way to it. A query that is cached and fresh is left alone, so pointing at a link again costs nothing.
 */
export function usePagePrefetch(to: To): () => void {
  const queryClient = useQueryClient();
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  const framework = useContext(UNSAFE_FrameworkContext);
  const href = useHref(to);
  return () => {
    if (!dataRouter || !framework) return;
    prefetchPage(href, dataRouter.router, framework, queryClient);
  };
}

type DataRouter = NonNullable<ContextType<typeof UNSAFE_DataRouterContext>>['router'];

function prefetchPage(href: string, router: DataRouter, framework: FrameworkContextValue, queryClient: QueryClient) {
  const matches = matchRoutes(router.routes, href) ?? [];
  for (const match of matches) {
    void prefetchRoute(match.route.id, match.params, framework, queryClient);
  }
}

async function prefetchRoute(
  routeId: string,
  params: Params,
  framework: FrameworkContextValue,
  queryClient: QueryClient
): Promise<void> {
  const module = await routeModuleOf(routeId, framework);
  const parsed = PageHandleSchema.safeParse(module?.handle);
  if (!parsed.success) return;
  const handle: PageHandle = parsed.data;
  handle.prefetch({ queryClient, params });
}

/**
 * A route's module: from the framework's cache once it has loaded it, otherwise imported from its URL in the
 * manifest, as the framework imports it (the browser loads each module once, whoever asks for it). Nothing if the
 * import fails, as after a deploy that replaced it: the page meets the failure, and says so, if it is opened.
 */
async function routeModuleOf(routeId: string, framework: FrameworkContextValue): Promise<RouteModule | undefined> {
  const loaded = framework.routeModules[routeId];
  if (loaded) return loaded;
  const route = framework.manifest.routes[routeId];
  if (!route) return undefined;
  try {
    const imported: RouteModule = await import(/* @vite-ignore */ route.module);
    return imported;
  } catch {
    return undefined;
  }
}
