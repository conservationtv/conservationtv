/** A page's path as it is now: a connector's pages were under `agents` before they were under `connectors`. */
export function withConnectorPath(path: string): string {
  return path.replace(/^(\/organisations\/[^/]+)\/agents(?=\/|$)/, '$1/connectors');
}
