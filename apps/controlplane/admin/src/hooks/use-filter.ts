import { useSearchParams } from 'react-router';

// A page's filters, as components/filters.tsx keeps them in its query string.

/** A filter's value from the query string, or undefined when it is blank or absent. */
export function useFilter(name: string): string | undefined {
  const [search] = useSearchParams();
  const value = search.get(name);
  return value === null || value === '' ? undefined : value;
}

/** The query string as one value, to key what should start over when any filter changes. */
export function useFilterKey(): string {
  const [search] = useSearchParams();
  return search.toString();
}
