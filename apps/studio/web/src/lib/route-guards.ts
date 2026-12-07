export const appHomePath = '/organisations';

export function signInPath(location: SignInReturn): string {
  return `/sign-in?redirect=${encodeURIComponent(location.pathname + location.search)}`;
}

export interface SignInReturn {
  pathname: string;
  search: string;
}

/** Where to go after signing in: the `redirect` query parameter, kept on this site, or else the app. */
export function signInDestination(params: URLSearchParams): string {
  const target = params.get('redirect') ?? appHomePath;
  return target.startsWith('/') && !target.startsWith('//') ? target : appHomePath;
}
