import { z } from 'zod';
import app from './app.ts';
import { createEnvironment, type PrivateService } from './env/config.ts';
import { withEnvironment } from './env/env.ts';
import { maintain } from './maintenance.ts';

/** A binding to fetch through, as a VPC service is: all that is asked of one before it is called. */
const FetcherSchema = z.looseObject({ fetch: z.custom<PrivateService['fetch']>(value => value instanceof Function) });
type Fetcher = z.output<typeof FetcherSchema>;

/** The private service bound as `name`. Their names come from the stack (`MACHINE_SERVICES`), so are looked up. */
const privateServiceOf = (env: Env) => {
  const bound = new Map<string, unknown>(Object.entries(env));
  return (name: string): PrivateService | undefined => {
    const binding = bound.get(name);
    const parsed = FetcherSchema.safeParse(binding);
    if (!parsed.success) return undefined;
    const fetcher: Fetcher = parsed.data;
    // Called on the binding itself, which is what a Workers binding's methods expect to be called on.
    return { fetch: (url, init) => fetcher.fetch.call(binding, url, init) };
  };
};

export default {
  async fetch(request, env, ctx) {
    const { environment, close } = createEnvironment({
      database: env.HYPERDRIVE.connectionString,
      assets: env.ASSETS
    });
    try {
      return await withEnvironment(environment, () => app.fetch(request));
    } finally {
      ctx.waitUntil(close());
    }
  },
  async scheduled(_controller, env, ctx) {
    const { environment, close } = createEnvironment({
      database: env.HYPERDRIVE.connectionString,
      privateService: privateServiceOf(env)
    });
    try {
      // Close sessions that stopped revalidating, mark their relays silent, and purge long-expired leases.
      await withEnvironment(environment, maintain);
    } finally {
      ctx.waitUntil(close());
    }
  }
} satisfies ExportedHandler<Env>;
