import { QueryClient } from '@tanstack/react-query';

// What the window asks of the app, it asks through here: queries for what it shows, mutations for its commands.

/** What a command's mutation says of itself. */
interface CommandMeta {
  /** The command's failure is shown where it was asked for, not in the window's notice. */
  inline?: boolean;
}

declare module '@tanstack/react-query' {
  interface Register {
    mutationMeta: CommandMeta;
  }
}

/**
 * The app is asked in-process, not over a network: it answers whether or not the machine is online, an answer stays
 * right until the app says it `changed` (view.ts), and one that failed would fail again.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      networkMode: 'always',
      staleTime: Infinity,
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false
    },
    mutations: { networkMode: 'always', retry: false }
  }
});
