import app from './app.ts';
import { createEnvironment } from './env/config.ts';
import { withEnvironment } from './env/env.ts';
import { maintain } from './maintenance.ts';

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
    const { environment, close } = createEnvironment({ database: env.HYPERDRIVE.connectionString });
    try {
      // Close sessions that stopped revalidating, mark their relays silent, and purge long-expired leases.
      await withEnvironment(environment, maintain);
    } finally {
      ctx.waitUntil(close());
    }
  }
} satisfies ExportedHandler<Env>;
