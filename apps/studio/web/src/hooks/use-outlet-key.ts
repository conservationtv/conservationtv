import { useMatches } from 'react-router';

/**
 * A key for what a layout route's outlet holds: the route matched just beneath the layout, at its path. It changes
 * from one page to another, and stays as it is while a route nested in the page (a dialog routed over a list, a
 * settings tab) comes and goes.
 */
export function useOutletKey(layoutRouteId: string): string {
  const matches = useMatches();
  const layout = matches.findIndex(match => match.id === layoutRouteId);
  const page = matches[layout + 1];
  return page === undefined ? layoutRouteId : `${page.id}:${page.pathname}`;
}
